// `cosmo.json` loading (specs/cli.md): one config, flags override, `env:`
// URL indirection so the file never holds credentials. All commands search
// upward from cwd; missing config + missing flags degrades to the ad-hoc
// behavior ($DATABASE_URL, stdout).
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getEnv } from '../runtime/env.ts';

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
  /** `subscription-setup` provisioning knobs (specs/cli.md). */
  subscription?: {
    /** Tenant column exposed through `REPLICA IDENTITY USING INDEX` over
     * `(pk…, <column>)` on every table carrying it. */
    tenantKey?: string;
  };
  /** Import specifier emitted for cosmo types (default `cosmo`). */
  import?: string;
  /** `cosmo migrate` (specs/migrations.md). */
  migrations?: {
    /** Migration files directory, config-relative (default `migrations`). */
    dir?: string;
    /** Ledger table name, an identifier (default `cosmo_migrations`). */
    table?: string;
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
    /** Stand by when the slot is held, and take it over when it clears,
     * instead of exiting (specs/relay-ha.md). */
    ha?: boolean;
    /** How often a standby polls for the slot (default 1000). */
    acquireIntervalMs?: number;
    /** Decode-everything window at start (default 2000). */
    graceMs?: number;
    /** The same window after taking the slot over (default 10000). */
    takeoverGraceMs?: number;
    /** How long a leader with no stream keeps serving before it demotes
     * (default 30000). */
    stallTimeoutMs?: number;
    /** How long a process that stepped down leaves the slot alone, so the
     * standby takes it (default 10000). */
    stepDownHoldMs?: number;
    /** This process's standing among an `--ha` set: higher wins, equal is
     * no preference (default 0, any integer — specs/relay-ha.md
     * "Preference and failback"). */
    priority?: number;
    /** How long a healthier-placed standby must stand before this process
     * hands the slot to it; 0 disables failback (default 30000). */
    failbackAfterMs?: number;
  };
}

export const DEFAULT_MIGRATIONS_DIR = 'migrations';
export const DEFAULT_MIGRATIONS_TABLE = 'cosmo_migrations';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A config error is a user error: reported, exit 1, no stack trace. */
export class CliError extends Error {}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function parseConfig(text: string, path: string): CosmoConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliError(`cosmo: invalid JSON in ${path}: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`cosmo: ${path} must contain a JSON object`);
  }
  const config = parsed as Record<string, unknown>;
  const bad = (key: string): never => {
    throw new CliError(`cosmo: ${path}: invalid value for "${key}"`);
  };
  for (
    const key of [
      'url',
      'metadata',
      'classes',
      'seed',
      'publication',
      'import',
    ] as const
  ) {
    if (config[key] !== undefined && typeof config[key] !== 'string') bad(key);
  }
  if (config.models !== undefined) {
    const models = config.models;
    if (
      models === null || typeof models !== 'object' || Array.isArray(models)
    ) {
      bad('models');
    }
    const m = models as Record<string, unknown>;
    for (const key of ['base', 'entry'] as const) {
      if (m[key] !== undefined && typeof m[key] !== 'string') {
        bad(`models.${key}`);
      }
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
    if (sub.tenantKey !== undefined && typeof sub.tenantKey !== 'string') {
      bad('subscription.tenantKey');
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
    if (m.dir !== undefined && typeof m.dir !== 'string') bad('migrations.dir');
    if (
      m.table !== undefined &&
      (typeof m.table !== 'string' || !IDENTIFIER.test(m.table))
    ) {
      bad('migrations.table');
    }
  }
  if (config.relay !== undefined) {
    const relay = config.relay;
    if (relay === null || typeof relay !== 'object' || Array.isArray(relay)) {
      bad('relay');
    }
    const r = relay as Record<string, unknown>;
    for (const key of ['listen', 'slot'] as const) {
      if (r[key] !== undefined && typeof r[key] !== 'string') {
        bad(`relay.${key}`);
      }
    }
    if (r.token !== undefined) {
      if (typeof r.token !== 'string') bad('relay.token');
      if (!(r.token as string).startsWith('env:')) {
        throw new CliError(
          `cosmo: ${path}: relay.token must be an env: reference — credentials never live in the config file`,
        );
      }
    }
    if (r.ha !== undefined && typeof r.ha !== 'boolean') bad('relay.ha');
    for (
      const key of [
        'replayBytes',
        'socketBytes',
        'acquireIntervalMs',
        'graceMs',
        'takeoverGraceMs',
        'stallTimeoutMs',
        'stepDownHoldMs',
      ] as const
    ) {
      if (
        r[key] !== undefined &&
        (typeof r[key] !== 'number' || !Number.isInteger(r[key]) ||
          (r[key] as number) < 1)
      ) {
        bad(`relay.${key}`);
      }
    }
    // A priority is any integer — a negative one is "never lead if anyone
    // else can" — and a failback window is non-negative, where 0 disables
    // failback (specs/relay-ha.md "Preference and failback").
    if (r.priority !== undefined && !Number.isInteger(r.priority)) {
      bad('relay.priority');
    }
    if (
      r.failbackAfterMs !== undefined &&
      (!Number.isInteger(r.failbackAfterMs) ||
        (r.failbackAfterMs as number) < 0)
    ) {
      bad('relay.failbackAfterMs');
    }
  }
  return config as CosmoConfig;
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
      throw new CliError(`cosmo: config not found: ${path}`);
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

/** Resolve the connection URL: flag > config (with `env:` indirection) >
 * $DATABASE_URL. Undefined when none is set — callers decide how loud. */
export function resolveUrl(
  config: CosmoConfig,
  urlFlag: string | undefined,
): string | undefined {
  if (urlFlag !== undefined) return urlFlag;
  if (config.url !== undefined) {
    if (config.url.startsWith('env:')) {
      const name = config.url.slice(4);
      const value = getEnv(name);
      if (value === undefined) {
        throw new CliError(
          `cosmo: config url points at env:${name}, which is not set`,
        );
      }
      return value;
    }
    return config.url;
  }
  return getEnv('DATABASE_URL');
}

/** Resolve an `env:<NAME>` reference the caller has already recognized
 * (`what` names the setting in the error). */
export function resolveEnvRef(value: string, what: string): string {
  const name = value.slice(4);
  const resolved = getEnv(name);
  if (resolved === undefined) {
    throw new CliError(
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
