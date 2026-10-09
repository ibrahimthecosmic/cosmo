// `cosmo.json` loading (specs/cli.md): one config, flags override, `env:`
// URL indirection so the file never holds credentials. All commands search
// upward from cwd; missing config + missing flags degrades to the ad-hoc
// behavior ($DATABASE_URL, stdout).
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getEnv } from '../runtime/env.ts';
import { nearestName } from '../client/context.ts';
import { connectionUrlMiss } from '../client/options.ts';
import { isPublicationName, PUBLICATION_RULE } from '../client/transport.ts';
import { withoutBom } from './json.ts';
import { MAX_TIMER_MS } from '../runtime/timers.ts';

export interface CosmoConfig {
  /** Connection URL, or `env:<NAME>` indirection. */
  url?: string;
  models?: {
    /** `pull`'s output — generated, overwritten. */
    base?: string;
    /** User-owned entry file — what `generate` reads. */
    entry?: string;
  };
  /** `generate`'s output. */
  metadata?: string;
  /** `generate`'s optional shape-classes output
   * (specs/decorated-classes.md). */
  classes?: string;
  /** The module `cosmo seed` runs (specs/seeding.md), config-relative. */
  seed?: string;
  /** Subscriptions publication name (default `cosmo`). */
  publication?: string;
  /** The name this project goes by in a database it shares with others
   * (B263, B264): the publication records which tables it wants, so another
   * project's `subscription-setup` keeps them, and the migrations ledger
   * tags its rows, so another project's history is not this one's. Unset,
   * neither is told apart — one app per database. */
  project?: string;
  /** The tenant column (specs/tenant-scopes.md, B260): `pull` tags it
   * `Tenant<…>` on every table that has it NOT NULL, so `db.$scope(…)`
   * filters and stamps those models and the root client refuses them. It
   * implies `subscription.tenantKey`. */
  tenantKey?: string;
  /** `subscription-setup` provisioning knobs (specs/cli.md). */
  subscription?: {
    /** Tenant column exposed through `REPLICA IDENTITY USING INDEX` over
     * `(pk…, <column>)` on every table carrying it. Replica identity only:
     * the top-level `tenantKey` also scopes the client. */
    tenantKey?: string;
  };
  /** Import specifier emitted for cosmo types (default `cosmo`). */
  import?: string;
  /** `cosmo pull` (specs/cli.md). */
  pull?: {
    /** Tables pull neither emits nor warns about: `name` (any schema) or
     * `schema.name`, `*` matching any run of characters (B220). */
    exclude?: string[];
  };
  /** `cosmo migrate` (specs/migrations.md). */
  migrations?: {
    /** Migration files directory, config-relative (default `migrations`). */
    dir?: string;
    /** Ledger table name, an identifier (default `cosmo_migrations`). */
    table?: string;
    /** Each statement's `lock_timeout`, milliseconds (default 5000; `0`
     * waits as long as it takes). A transactional file that trips it is
     * retried (B236). */
    lockTimeout?: number;
    /** Each statement's `statement_timeout`, milliseconds (default `0`: no
     * cap, whatever the server's or the role's own, B411). */
    statementTimeout?: number;
  };
  /** `cosmo relay` (specs/relay.md "Step 2"). */
  relay?: {
    /** `host:port` to listen on (default `127.0.0.1:7433`). */
    listen?: string;
    /** The relay's durable slot (default `cosmo_relay_<publication>`). */
    slot?: string;
    /** The shared secret, `env:<NAME>` only — never a literal. */
    token?: string;
    /** Replay buffer cap in bytes (default 64 MiB). */
    replayBytes?: number;
    /** Per-connection backlog cap in bytes (default 8 MiB). */
    socketBytes?: number;
    /** What one transaction may buffer before its tables are sent as
     * whole-table marks (default 4 MiB; B330). */
    txBytes?: number;
    /** Stand by when the slot is held, and take it over when it clears,
     * instead of exiting (specs/relay-ha.md). */
    ha?: boolean;
    /** How often a standby polls for the slot (default 1000). */
    acquireInterval?: number;
    /** Decode-everything window at start (default 2000). */
    grace?: number;
    /** The same window after taking the slot over (default 10000). */
    takeoverGrace?: number;
    /** How long a leader with no stream keeps serving before it demotes
     * (default 30000). */
    stallTimeout?: number;
    /** How long a process that stepped down leaves the slot alone, so the
     * standby takes it (default 10000). */
    stepDownHold?: number;
    /** This process's standing among an `--ha` set: higher wins, equal is
     * no preference (default 0, any integer — specs/relay-ha.md
     * "Preference and failback"). */
    priority?: number;
    /** How long a healthier-placed standby must stand before this process
     * hands the slot to it; 0 disables failback (default 30000). */
    failbackAfter?: number;
  };
}

export const DEFAULT_MIGRATIONS_DIR = 'migrations';
export const DEFAULT_MIGRATIONS_TABLE = 'cosmo_migrations';
/** `migrations.lockTimeout`'s default (B236, decided 2026-10-02). */
export const DEFAULT_LOCK_TIMEOUT = 5000;
/** An unquoted SQL identifier: the ledger table name must be one. */
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Postgres's identifier limit (`NAMEDATALEN - 1`): a longer name is
 * truncated to it, so two names alike in their first 63 bytes are one
 * table (B419). */
export const MAX_IDENTIFIER_BYTES = 63;
/** The widest relay priority an HA advertisement carries (B417): nine
 * digits, either sign — `preference.ts` parses no more, so a wider one made
 * its relay invisible to the set. */
export const MAX_PRIORITY = 999_999_999;

/** The name an `env:<NAME>` reference reads, refused when there is none
 * (B418): `env:` alone asked the runtime for the variable `''`, which threw
 * a raw `TypeError: Key is an empty string` at exit 4. */
export function envName(value: string, what: string): string {
  const name = value.slice(4);
  if (name.trim() === '') {
    throw new UsageError(
      `cosmo: ${what} is env: with no variable name — write env:<NAME>`,
    );
  }
  return name;
}

/** Every key the file has, per block. A key outside them is refused with the
 * nearest one (backlog B72): every known key was type-checked and nothing
 * looked at the rest, so `model` for `models` sent `pull` to stdout and wrote
 * nothing at exit 0, and `metadat` was never read at all. Exported for
 * `tests/unit/surface_test.ts`, which holds docs/compatibility.md to it
 * (B420). */
export const KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['', [
    'url',
    'models',
    'metadata',
    'classes',
    'seed',
    'publication',
    'project',
    'tenantKey',
    'subscription',
    'import',
    'pull',
    'migrations',
    'relay',
  ]],
  ['models', ['base', 'entry']],
  ['pull', ['exclude']],
  ['subscription', ['tenantKey']],
  ['migrations', ['dir', 'table', 'lockTimeout', 'statementTimeout']],
  ['relay', [
    'listen',
    'slot',
    'token',
    'replayBytes',
    'socketBytes',
    'txBytes',
    'ha',
    'acquireInterval',
    'grace',
    'takeoverGrace',
    'stallTimeout',
    'stepDownHold',
    'priority',
    'failbackAfter',
  ]],
]);

/** An error the CLI words for the user: reported as its message, no stack
 * trace. Exit 4 (the command ran and failed), or 2 as a `UsageError`. */
export class CliError extends Error {}

/** The command line or the configuration cannot be used as given — an
 * unknown or repeated flag, a bad flag value, a cosmo.json that does not
 * parse, a path or URL that is not configured. Exit 2, where a command that
 * ran and failed is 4 (specs/cli.md "Exit codes", B230): a script can tell
 * "fix the invocation" from "the run went wrong". */
export class UsageError extends CliError {}

function readIfExists(path: string): string | undefined {
  try {
    return withoutBom(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function parseConfig(text: string, path: string): CosmoConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`cosmo: invalid JSON in ${path}: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError(`cosmo: ${path} must contain a JSON object`);
  }
  const config = parsed as Record<string, unknown>;
  const bad = (key: string): never => {
    throw new UsageError(`cosmo: ${path}: invalid value for "${key}"`);
  };
  const closed = (block: string, record: Record<string, unknown>): void => {
    const known = KEYS.get(block)!;
    const prefix = block === '' ? '' : `${block}.`;
    for (const key of Object.keys(record)) {
      if (known.includes(key)) continue;
      const renamed = RENAMED.get(`${prefix}${key}`);
      if (renamed !== undefined) {
        throw new UsageError(
          `cosmo: ${path}: "${prefix}${key}" is now "${prefix}${renamed}" — duration options are bare, in milliseconds, as migrations.lockTimeout and the --${
            renamed.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
          } flag are`,
        );
      }
      const near = nearestName(key, known);
      throw new UsageError(
        `cosmo: ${path}: unknown key "${prefix}${key}"${
          near === undefined ? '' : ` (did you mean "${prefix}${near}"?)`
        }`,
      );
    }
  };
  closed('', config);
  /** A string that names something cannot be blank (B419): `"project": ""`
   * was an identity of its own — not "unset" — and `"migrations": { "dir":
   * "" }` read the project root as the migrations directory. */
  const blank = (key: string, value: unknown): void => {
    if (typeof value === 'string' && value.trim() === '') {
      throw new UsageError(
        `cosmo: ${path}: invalid value for "${key}": it is blank — leave the key out for its default`,
      );
    }
  };
  for (
    const key of [
      'url',
      'metadata',
      'classes',
      'seed',
      'publication',
      'project',
      'tenantKey',
      'import',
    ] as const
  ) {
    if (config[key] !== undefined && typeof config[key] !== 'string') bad(key);
    // A publication has a rule of its own, which names what a blank one
    // lacks (below).
    if (key !== 'publication') blank(key, config[key]);
  }
  if (typeof config.url === 'string' && config.url.startsWith('env:')) {
    envName(config.url, `${path}: "url"`);
  }
  // The stream reads the name unquoted, so a name every other statement
  // quotes streamed nothing (src/client/transport.ts `isPublicationName`).
  if (
    config.publication !== undefined && !isPublicationName(config.publication)
  ) {
    throw new UsageError(
      `cosmo: ${path}: publication ${
        JSON.stringify(config.publication)
      } ${PUBLICATION_RULE}`,
    );
  }
  if (config.models !== undefined) {
    const models = config.models;
    if (
      models === null || typeof models !== 'object' || Array.isArray(models)
    ) {
      bad('models');
    }
    const m = models as Record<string, unknown>;
    closed('models', m);
    for (const key of ['base', 'entry'] as const) {
      if (m[key] !== undefined && typeof m[key] !== 'string') {
        bad(`models.${key}`);
      }
      blank(`models.${key}`, m[key]);
    }
  }
  if (config.subscription !== undefined) {
    const subscription = config.subscription;
    if (
      subscription === null || typeof subscription !== 'object' ||
      Array.isArray(subscription)
    ) {
      bad('subscription');
    }
    const sub = subscription as Record<string, unknown>;
    closed('subscription', sub);
    if (sub.tenantKey !== undefined && typeof sub.tenantKey !== 'string') {
      bad('subscription.tenantKey');
    }
    blank('subscription.tenantKey', sub.tenantKey);
    // The top-level key implies this one; two different columns would
    // scope the client by one and give the other the replica identity.
    if (
      config.tenantKey !== undefined && sub.tenantKey !== undefined &&
      sub.tenantKey !== config.tenantKey
    ) {
      throw new UsageError(
        `cosmo: ${path}: tenantKey ${
          JSON.stringify(config.tenantKey)
        } and subscription.tenantKey ${
          JSON.stringify(sub.tenantKey)
        } name different columns — tenantKey implies subscription.tenantKey; keep one`,
      );
    }
  }
  if (config.pull !== undefined) {
    const pull = config.pull;
    if (pull === null || typeof pull !== 'object' || Array.isArray(pull)) {
      bad('pull');
    }
    const p = pull as Record<string, unknown>;
    closed('pull', p);
    if (
      p.exclude !== undefined &&
      (!Array.isArray(p.exclude) ||
        !p.exclude.every((item) =>
          typeof item === 'string' && item.trim() !== ''
        ))
    ) {
      bad('pull.exclude');
    }
  }
  if (config.migrations !== undefined) {
    const migrations = config.migrations;
    if (
      migrations === null || typeof migrations !== 'object' ||
      Array.isArray(migrations)
    ) {
      bad('migrations');
    }
    const m = migrations as Record<string, unknown>;
    closed('migrations', m);
    if (m.dir !== undefined && typeof m.dir !== 'string') bad('migrations.dir');
    blank('migrations.dir', m.dir);
    if (
      m.table !== undefined &&
      (typeof m.table !== 'string' || !IDENTIFIER.test(m.table))
    ) {
      bad('migrations.table');
    }
    if (
      typeof m.table === 'string' && m.table.length > MAX_IDENTIFIER_BYTES
    ) {
      throw new UsageError(
        `cosmo: ${path}: invalid value for "migrations.table": it is ${m.table.length} bytes, past Postgres's ${MAX_IDENTIFIER_BYTES}-byte identifier limit — the server would truncate it, and two names alike in their first ${MAX_IDENTIFIER_BYTES} bytes would share one ledger`,
      );
    }
    // Each reaches `SET lock_timeout` / `statement_timeout`, whose cap is
    // the same INT_MAX a timer keeps: past it the run connected, then failed
    // at the first file (B418).
    for (const key of ['lockTimeout', 'statementTimeout'] as const) {
      if (
        m[key] !== undefined &&
        (!Number.isSafeInteger(m[key]) || (m[key] as number) < 0 ||
          (m[key] as number) > MAX_TIMER_MS)
      ) {
        bad(`migrations.${key}`);
      }
    }
  }
  if (config.relay !== undefined) {
    const relay = config.relay;
    if (relay === null || typeof relay !== 'object' || Array.isArray(relay)) {
      bad('relay');
    }
    const r = relay as Record<string, unknown>;
    closed('relay', r);
    for (const key of ['listen', 'slot'] as const) {
      if (r[key] !== undefined && typeof r[key] !== 'string') {
        bad(`relay.${key}`);
      }
      blank(`relay.${key}`, r[key]);
    }
    if (r.token !== undefined) {
      if (typeof r.token !== 'string') bad('relay.token');
      if (!(r.token as string).startsWith('env:')) {
        throw new UsageError(
          `cosmo: ${path}: relay.token must be an env: reference — credentials never live in the config file`,
        );
      }
      envName(r.token as string, `${path}: "relay.token"`);
    }
    if (r.ha !== undefined && typeof r.ha !== 'boolean') bad('relay.ha');
    // Byte counts, and durations: those reach a timer, which fires at once
    // past 2^31 − 1 ms (B385).
    for (
      const [key, max] of [
        ['replayBytes', Infinity],
        ['socketBytes', Infinity],
        ['txBytes', Infinity],
        ['acquireInterval', MAX_TIMER_MS],
        ['grace', MAX_TIMER_MS],
        ['takeoverGrace', MAX_TIMER_MS],
        ['stallTimeout', MAX_TIMER_MS],
        ['stepDownHold', MAX_TIMER_MS],
      ] as const
    ) {
      if (
        r[key] !== undefined &&
        (typeof r[key] !== 'number' || !Number.isInteger(r[key]) ||
          (r[key] as number) < 1 || (r[key] as number) > max)
      ) {
        bad(`relay.${key}`);
      }
    }
    // A priority is any integer of up to nine digits — a negative one is
    // "never lead if anyone else can" — and a failback window is
    // non-negative, where 0 disables failback (specs/relay-ha.md
    // "Preference and failback").
    if (
      r.priority !== undefined &&
      (!Number.isInteger(r.priority) ||
        Math.abs(r.priority as number) > MAX_PRIORITY)
    ) {
      bad('relay.priority');
    }
    if (
      r.failbackAfter !== undefined &&
      (!Number.isInteger(r.failbackAfter) ||
        (r.failbackAfter as number) < 0 ||
        (r.failbackAfter as number) > MAX_TIMER_MS)
    ) {
      bad('relay.failbackAfter');
    }
  }
  return config as CosmoConfig;
}

/** Keys renamed before 1.0 (B326, decided 2026-10-06): inputs are bare,
 * readings carry `Ms`. The old spelling is refused by name, pointing at
 * the new one, rather than ignored or silently accepted. */
const RENAMED: ReadonlyMap<string, string> = new Map(
  Object.entries({
    acquireIntervalMs: 'acquireInterval',
    graceMs: 'grace',
    takeoverGraceMs: 'takeoverGrace',
    stallTimeoutMs: 'stallTimeout',
    stepDownHoldMs: 'stepDownHold',
    failbackAfterMs: 'failbackAfter',
  }).map(([old, now]) => [`relay.${old}`, now]),
);

/** The column `subscription-setup` gives the tenant-key replica identity:
 * `subscription.tenantKey`, or the top-level `tenantKey` that implies it
 * (specs/tenant-scopes.md) — with the key that set it, so a message names
 * what the user wrote (B317). */
export function replicaTenantKey(
  config: CosmoConfig,
): { column: string; key: 'subscription.tenantKey' | 'tenantKey' } | undefined {
  const sub = config.subscription?.tenantKey;
  if (sub !== undefined) return { column: sub, key: 'subscription.tenantKey' };
  return config.tenantKey === undefined
    ? undefined
    : { column: config.tenantKey, key: 'tenantKey' };
}

/** Search for `cosmo.json` upward from `cwd`; `configPath` (--config)
 * overrides the search and must exist. Returns the parsed config plus the
 * directory config-relative paths resolve against. */
export function loadConfig(
  cwd: string,
  configPath?: string,
): { config: CosmoConfig; dir: string } {
  if (configPath !== undefined) {
    const path = resolve(cwd, configPath);
    const text = readIfExists(path);
    if (text === undefined) {
      throw new UsageError(`cosmo: config not found: ${path}`);
    }
    return { config: parseConfig(text, path), dir: dirname(path) };
  }
  let dir = resolve(cwd);
  while (true) {
    const path = join(dir, 'cosmo.json');
    const text = readIfExists(path);
    if (text !== undefined) {
      return { config: parseConfig(text, path), dir };
    }
    const parent = dirname(dir);
    if (parent === dir) return { config: {}, dir: resolve(cwd) };
    dir = parent;
  }
}

/** The connection URL: flag > config (with `env:` indirection) >
 * $DATABASE_URL — required, and a Postgres URL. The driver reads any string
 * as one and ignores its scheme, so `mysql://…` failed as a DNS lookup, and
 * an empty string connected as the operating-system user to the default
 * database (backlog B72). Each refusal names where the URL came from and
 * never the URL, which carries credentials. */
export function connectionUrl(
  config: CosmoConfig,
  urlFlag: string | undefined,
): string {
  let url: string | undefined;
  let source: string;
  if (urlFlag !== undefined) {
    url = urlFlag;
    source = '--url';
  } else if (config.url !== undefined) {
    if (config.url.startsWith('env:')) {
      const name = envName(config.url, 'config url');
      url = getEnv(name);
      if (url === undefined) {
        throw new UsageError(
          `cosmo: config url points at env:${name}, which is not set`,
        );
      }
      source = `env:${name} (cosmo.json url)`;
    } else {
      url = config.url;
      source = 'cosmo.json url';
    }
  } else {
    url = getEnv('DATABASE_URL');
    source = '$DATABASE_URL';
  }
  if (url === undefined) {
    throw new UsageError(
      'cosmo: no connection URL (pass --url, set cosmo.json url, or set DATABASE_URL)',
    );
  }
  if (url === '') {
    throw new UsageError(`cosmo: the connection URL from ${source} is empty`);
  }
  const miss = connectionUrlMiss(url);
  if (miss !== undefined) {
    throw new UsageError(`cosmo: the connection URL from ${source} ${miss}`);
  }
  return url;
}

/** Resolve an `env:<NAME>` reference the caller has already recognized
 * (`what` names the setting in the error). */
export function resolveEnvRef(value: string, what: string): string {
  const name = envName(value, what);
  const resolved = getEnv(name);
  if (resolved === undefined) {
    throw new UsageError(
      `cosmo: ${what} points at env:${name}, which is not set`,
    );
  }
  return resolved;
}

/** Resolve a config-relative path against the config's directory; flags and
 * absolute paths pass through against cwd semantics. */
export function resolvePath(
  dir: string,
  path: string,
): string {
  return isAbsolute(path) ? path : resolve(dir, path);
}
