#!/usr/bin/env node
// cosmo CLI (specs/cli.md): `pull` (DB → base interfaces), `generate`
// (models → metadata artifact), `subscription-setup` (publication + replica
// identity), `migrate` (SQL migration files, specs/migrations.md), `seed`
// (a module run against a client, specs/seeding.md), `relay` (one slot per
// database fanned out to app instances, specs/relay.md). One config
// (`cosmo.json`), flags override.
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { exit, getArgs, getCwd, isMain } from '../runtime/env.ts';
import {
  CliError,
  connectionUrl,
  type CosmoConfig,
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_MIGRATIONS_TABLE,
  loadConfig,
  MAX_PRIORITY,
  replicaTenantKey,
  resolveEnvRef,
  resolvePath,
  UsageError,
} from './config.ts';
import { isPublicationName, PUBLICATION_RULE } from '../client/transport.ts';
import { nearestName } from '../client/names.ts';
import { refusedAtConnect } from '../client/replicas.ts';
import { VERSION } from '../version.ts';
import { MAX_TIMER_MS, TIMER_BOUND } from '../runtime/timers.ts';
import { pull, type PullOptions } from './pull.ts';
// `generate` is loaded where it runs (B202): it reaches the TypeScript
// compiler (extract.ts), ~280 ms and ~70 MB that `migrate status`, `seed`
// and a long-running `relay` never use.
const loadGenerate = () => import('./generate.ts');
import { pendingTenantKey, subscriptionSetup } from './subscription.ts';
import { seed } from './seed.ts';
import { Interrupted } from './session.ts';
import { relay, RELAY_DEFAULTS } from './relay.ts';
import {
  aheadMessage,
  ledgerAhead,
  migrate,
  migrateBaseline,
  migrateNew,
  migrateReset,
  migrateStatus,
} from './migrate/mod.ts';

const USAGE = `cosmo — type-first Postgres ORM for TypeScript

Usage:
  cosmo pull [options]                Introspect the DB and (re)generate the
                                      base interfaces + introspection cache.
  cosmo generate [options]            Extract the metadata artifact from the
                                      final model interfaces.
  cosmo subscription-setup [options]  Reconcile the publication with the
                                      model tables / set replica identities.
  cosmo migrate [options]             Apply pending SQL migration files,
                                      reconcile the publication, then pull
                                      and report artifact drift.
  cosmo migrate status                List applied / pending / modified files
                                      (exit 1 when anything is pending).
  cosmo migrate new <name>            Scaffold a timestamped migration file.
  cosmo migrate baseline [--force]    Record every file as applied without
                                      running it (adopting an existing DB).
  cosmo migrate reset [--database]    Drop every schema (or the database),
                                      apply every file, then seed — a dev
                                      database rebuilt from this checkout.
  cosmo seed [file]                   Run a seed module against a client built
                                      from the config (config: seed).
  cosmo relay [options]               Own one replication slot and fan its
                                      transactions out to app instances over
                                      WebSocket (config: relay).

Options (a command refuses one it does not read; migrate also takes the pull
and generate options its hand-off uses):
  --url <postgres-url>   Any command: connection URL (default: config url,
                         $DATABASE_URL).
  --config <path>        Any command: config file (default: cosmo.json,
                         searched upward).
  --base <path>          pull / generate: generated base file (config:
                         models.base).
  --entry <path>         pull / generate: user-owned entry file (config:
                         models.entry).
  --metadata <path>      Metadata artifact, a .ts module (config: metadata)
                         — generate writes it and its .json data beside
                         it; subscription-setup and seed read it.
  --classes <path>       generate: also emit framework-neutral shape classes
                         (config: classes).
  --import <specifier>   pull / generate: import specifier for cosmo types
                         (default: cosmo).
  --schema <name>        pull: restrict to schema (repeatable; default: all).
  --split                pull: one file per model + barrel.
  --no-scaffold          pull: skip entry-file scaffolding.
  --check                generate: verify the artifact is current; exit 1 on
                         drift instead of writing.
  --publication <name>   subscription-setup / relay / generate: publication
                         name (config: publication; default: cosmo). generate
                         records it in the artifact so the client reads the
                         same name.
  --narrow               subscription-setup: recreate an existing FOR ALL
                         TABLES publication as the model table list.
  --all-tables           subscription-setup: create a FOR ALL TABLES
                         publication instead (no metadata artifact needed).
  --replica-identity-full <table>
                         subscription-setup: set REPLICA IDENTITY FULL
                         (repeatable).
  --tenant-key <column>  subscription-setup: on every table carrying the
                         column, REPLICA IDENTITY USING INDEX over
                         (pk…, column) (config: tenantKey or
                         subscription.tenantKey).
  --drop-slot <name>     subscription-setup: drop a durable replication
                         slot (and do nothing else); errors while active.
  --prune                subscription-setup: drop every table no model of
                         this artifact covers, even one another project
                         (cosmo.json project) recorded wanting.
  --dir <path>           migrate: migrations directory (config:
                         migrations.dir; default migrations).
  --dry-run              migrate: list what would run; apply nothing.
  --repair               migrate: re-record checksums of modified files.
  --allow-out-of-order   migrate: apply pending files that sort before an
                         applied one.
  --no-pull              migrate: skip the pull + generate --check hand-off
                         (the publication reconcile still runs).
  --force                pull: replace an introspection cache a newer
                         cosmo wrote.
                         migrate baseline: allow a non-empty ledger.
                         migrate reset: reset a database not on this machine,
                         or one whose ledger another project shares.
  --database             migrate reset: drop and create the database itself
                         instead of its schemas.
  --listen <host:port>   relay: listen address (config: relay.listen;
                         default 127.0.0.1:7433).
  --slot <name>          relay: the durable slot (config: relay.slot;
                         default cosmo_relay_<publication>).
  --token env:<NAME>     relay: the shared secret's environment variable
                         (config: relay.token). Required unless
                         --insecure-no-auth, which needs a loopback --listen.
  --temporary            relay: a temporary slot (development).
  --replay-bytes <n>     relay: replay buffer cap (config: relay.replayBytes;
                         default 64 MiB).
  --socket-bytes <n>     relay: per-connection backlog cap (config:
                         relay.socketBytes; default 8 MiB).
  --tx-bytes <n>         relay: what one transaction may buffer before its
                         tables are sent as whole-table marks (config:
                         relay.txBytes; default 4 MiB).
  --ha                   relay: stand by when the slot is held and take it
                         over when it clears, instead of exiting (config:
                         relay.ha; docs/relay/failover.md).
  --acquire-interval <ms>
                         relay: how often a standby polls for the slot
                         (config: relay.acquireInterval; default 1000).
  --grace <ms>           relay: decode-everything window at start (config:
                         relay.grace; default 2000).
  --takeover-grace <ms>  relay: the same window after taking over (config:
                         relay.takeoverGrace; default 10000).
  --stall-timeout <ms>   relay: how long a leader with no stream keeps
                         serving before it demotes (config:
                         relay.stallTimeout; default 30000).
  --step-down-hold <ms>  relay: how long a process that stepped down leaves
                         the slot alone (config: relay.stepDownHold;
                         default 10000).
  --ha-priority <n>      relay: this process's standing among an --ha set —
                         higher wins, equal is no preference (config:
                         relay.priority; default 0; an integer of up to
                         nine digits, either sign).
  --failback-after <ms>  relay: how long a healthier-placed standby must
                         stand before this process hands the slot over; 0
                         disables failback (config: relay.failbackAfter;
                         default 30000).
  -h, --help             Show this help.
  -v, --version          Print cosmo's version.

Exit codes:
  0    done
  1    the check found something: migrate status (pending, modified, …),
       generate --check (stale or missing artifact)
  2    usage or configuration error: an unknown command or flag, a bad
       value, cosmo.json, a path or URL not configured
  3    could not reach the database
  4    the command ran and failed (a migration statement, a seed, …)
  130  interrupted (SIGINT / SIGTERM)
`;

/** What the exit code means (specs/cli.md "Exit codes", B230). Part of the
 * CLI's contract: CI scripts branch on these. */
export const EXIT = {
  ok: 0,
  found: 1,
  usage: 2,
  unreachable: 3,
  failed: 4,
} as const;

const COMMANDS = [
  'pull',
  'generate',
  'subscription-setup',
  'migrate',
  'seed',
  'relay',
];

export async function main(args: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(args);
  } catch (error) {
    console.error(parseFailure(error as Error));
    return EXIT.usage;
  }
  const { values, positionals, tokens } = parsed;

  const command = positionals[0];
  if (values.help === true) {
    console.log(USAGE);
    return EXIT.ok;
  }
  if (values.version === true) {
    // Beside a command it prints the version alone; a word that is no
    // command, or one the command does not take, is refused rather than
    // ignored (B418).
    if (command !== undefined) {
      try {
        if (!COMMANDS.includes(command)) {
          throw new UsageError(
            `cosmo: --version takes no argument, got '${command}'`,
          );
        }
        checkInvocation(command, positionals, tokens);
      } catch (error) {
        console.error((error as Error).message);
        return EXIT.usage;
      }
    }
    console.log(VERSION);
    return EXIT.ok;
  }
  if (command === undefined) {
    console.error(USAGE);
    return EXIT.usage;
  }

  try {
    checkInvocation(command, positionals, tokens);
    if (
      values.publication !== undefined &&
      !isPublicationName(values.publication)
    ) {
      throw new UsageError(
        `cosmo: --publication ${
          JSON.stringify(values.publication)
        } ${PUBLICATION_RULE}`,
      );
    }
    switch (command) {
      case 'pull': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const url = connectionUrl(config, values.url);
        // A database another branch migrated: its schema is about to land
        // in this checkout's files (B294).
        const ahead = await ledgerAhead({
          url,
          dir: resolvePath(
            dir,
            config.migrations?.dir ?? DEFAULT_MIGRATIONS_DIR,
          ),
          table: config.migrations?.table ?? DEFAULT_MIGRATIONS_TABLE,
          project: config.project,
        });
        if (ahead.length > 0) console.error(aheadMessage('cosmo pull', ahead));
        await pull(pullOptions(url, values, config, dir));
        return 0;
      }
      case 'generate': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const entryPath = values.entry ??
          (config.models?.entry !== undefined
            ? resolvePath(dir, config.models.entry)
            : undefined);
        if (entryPath === undefined) {
          throw new UsageError(
            'cosmo: no entry file (pass --entry or set models.entry in cosmo.json)',
          );
        }
        const basePath = values.base ??
          (config.models?.base !== undefined
            ? resolvePath(dir, config.models.base)
            : undefined);
        const metadataPath = values.metadata ??
          (config.metadata !== undefined
            ? resolvePath(dir, config.metadata)
            : undefined);
        const classesPath = values.classes ??
          (config.classes !== undefined
            ? resolvePath(dir, config.classes)
            : undefined);
        const { generate } = await loadGenerate();
        return generate({
          entryPath,
          basePath,
          metadataPath,
          classesPath,
          check: values.check === true,
          importSource: values.import ?? config.import ?? 'cosmo',
          // Undefaulted on purpose: the artifact records the name the
          // project chose, or nothing at all (backlog B48).
          publication: values.publication ?? config.publication,
          tenantKey: config.tenantKey,
          log: console.log,
          warn: console.error,
        });
      }
      case 'migrate': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const migrationsDir = values.dir ??
          resolvePath(dir, config.migrations?.dir ?? DEFAULT_MIGRATIONS_DIR);
        const table = config.migrations?.table ?? DEFAULT_MIGRATIONS_TABLE;
        const sub = positionals[1];
        if (sub === 'new') {
          const name = positionals[2];
          if (name === undefined) {
            throw new UsageError('cosmo migrate new: a name is required');
          }
          // The name's own checks are migrateNew's, as a UsageError.
          return migrateNew({ dir: migrationsDir, name, log: console.log });
        }
        const url = connectionUrl(config, values.url);
        const connection = {
          url,
          dir: migrationsDir,
          table,
          log: console.log,
          warn: console.error,
          project: config.project,
        };
        if (sub === 'status') return await migrateStatus(connection);
        if (sub === 'baseline') {
          return await migrateBaseline({
            ...connection,
            force: values.force === true,
            signals: true,
          });
        }
        const handOff = new HandOff(url, values, config, dir);
        const run = {
          ...connection,
          dryRun: values['dry-run'] === true,
          repair: values.repair === true,
          allowOutOfOrder: values['allow-out-of-order'] === true,
          lockTimeout: config.migrations?.lockTimeout,
          statementTimeout: config.migrations?.statementTimeout,
          signals: true,
          afterRun: () => handOff.reconcile(),
          afterApply: values['no-pull'] === true
            ? undefined
            : () => handOff.pull(),
        };
        if (sub !== 'reset') return await migrate(run);
        // The seed's inputs are checked before anything is dropped.
        const seedPath = config.seed === undefined
          ? undefined
          : resolvePath(dir, config.seed);
        const metadataPath = handOff.metadataPath;
        if (seedPath !== undefined && metadataPath === undefined) {
          throw new UsageError(
            'cosmo migrate reset: cosmo.json names a seed but no metadata artifact (set metadata, or pass --metadata)',
          );
        }
        return await migrateReset({
          ...run,
          database: values.database === true,
          force: values.force === true,
          seed: seedPath === undefined ? undefined : () =>
            seed({
              url,
              seedPath,
              metadataPath: metadataPath!,
              log: console.log,
            }),
        });
      }
      case 'seed': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const url = connectionUrl(config, values.url);
        const seedPath = positionals[1] !== undefined
          ? resolvePath(getCwd(), positionals[1])
          : (config.seed !== undefined
            ? resolvePath(dir, config.seed)
            : undefined);
        if (seedPath === undefined) {
          throw new UsageError(
            'cosmo seed: no seed module (pass the file, or set seed in cosmo.json)',
          );
        }
        const metadataPath = values.metadata ??
          (config.metadata !== undefined
            ? resolvePath(dir, config.metadata)
            : undefined);
        if (metadataPath === undefined) {
          throw new UsageError(
            'cosmo seed: no metadata artifact (pass --metadata or set metadata in cosmo.json)',
          );
        }
        return await seed({ url, seedPath, metadataPath, log: console.log });
      }
      case 'relay': {
        const { config } = loadConfig(getCwd(), values.config);
        const url = connectionUrl(config, values.url);
        const publication = values.publication ?? config.publication ??
          'cosmo';
        const tokenRef = values.token ?? config.relay?.token;
        if (tokenRef !== undefined && !tokenRef.startsWith('env:')) {
          throw new UsageError(
            'cosmo relay: --token takes an env: reference (--token env:COSMO_RELAY_TOKEN), never the secret itself',
          );
        }
        return await relay({
          url,
          publication,
          listen: values.listen ?? config.relay?.listen ??
            RELAY_DEFAULTS.listen,
          slot: values.slot ?? config.relay?.slot ??
            `cosmo_relay_${publication}`,
          temporary: values.temporary === true,
          token: tokenRef === undefined
            ? null
            : resolveEnvRef(tokenRef, 'relay.token'),
          insecureNoAuth: values['insecure-no-auth'] === true,
          replayBytes: byteFlag(values['replay-bytes'], '--replay-bytes') ??
            config.relay?.replayBytes ?? RELAY_DEFAULTS.replayBytes,
          socketBytes: byteFlag(values['socket-bytes'], '--socket-bytes') ??
            config.relay?.socketBytes ?? RELAY_DEFAULTS.socketBytes,
          txBytes: byteFlag(values['tx-bytes'], '--tx-bytes') ??
            config.relay?.txBytes ?? RELAY_DEFAULTS.txBytes,
          ha: values.ha === true || config.relay?.ha === true,
          acquireIntervalMs:
            msFlag(values['acquire-interval'], '--acquire-interval') ??
              config.relay?.acquireInterval,
          graceMs: msFlag(values.grace, '--grace') ?? config.relay?.grace,
          takeoverGraceMs:
            msFlag(values['takeover-grace'], '--takeover-grace') ??
              config.relay?.takeoverGrace,
          stallTimeoutMs: msFlag(values['stall-timeout'], '--stall-timeout') ??
            config.relay?.stallTimeout,
          stepDownHoldMs:
            msFlag(values['step-down-hold'], '--step-down-hold') ??
              config.relay?.stepDownHold,
          priority: priorityFlag(values['ha-priority']) ??
            config.relay?.priority,
          failbackAfterMs:
            msFlag(values['failback-after'], '--failback-after', 0) ??
              config.relay?.failbackAfter,
          log: console.error,
        });
      }
      case 'subscription-setup': {
        // Two requests in one invocation where only one can be answered: the
        // other used to be dropped without a word.
        if (values['drop-slot'] !== undefined) {
          const also =
            (['narrow', 'all-tables', 'tenant-key', 'prune'] as const)
              .find((flag) => values[flag] !== undefined) ??
              (values['replica-identity-full'] === undefined
                ? undefined
                : 'replica-identity-full');
          if (also !== undefined) {
            throw new UsageError(
              `cosmo subscription-setup: --drop-slot drops the slot and does nothing else, so --${also} would be ignored — run them separately`,
            );
          }
        }
        if (values.narrow === true && values['all-tables'] === true) {
          throw new UsageError(
            'cosmo subscription-setup: --narrow and --all-tables ask for opposite publications — --all-tables creates one FOR ALL TABLES, --narrow recreates that form as the model table list',
          );
        }
        const { config, dir } = loadConfig(getCwd(), values.config);
        const url = connectionUrl(config, values.url);
        await subscriptionSetup({
          url,
          publication: values.publication ?? config.publication ?? 'cosmo',
          metadataPath: values.metadata ??
            (config.metadata !== undefined
              ? resolvePath(dir, config.metadata)
              : undefined),
          narrow: values.narrow === true,
          allTables: values['all-tables'] === true,
          replicaIdentityFull: values['replica-identity-full'] ?? [],
          tenantKey: values['tenant-key'] ?? replicaTenantKey(config)?.column,
          dropSlot: values['drop-slot'],
          project: config.project,
          prune: values.prune === true,
          log: console.log,
          signals: true,
        });
        return 0;
      }
      default: {
        const near = nearestName(command, COMMANDS);
        console.error(
          `cosmo: unknown command '${command}'${
            near === undefined ? '' : ` (did you mean '${near}'?)`
          } — \`cosmo --help\` lists the commands`,
        );
        return EXIT.usage;
      }
    }
  } catch (error) {
    console.error(report(command, error));
    if (error instanceof Interrupted) return error.exitCode;
    if (error instanceof UsageError) return EXIT.usage;
    return connecting(error) ? EXIT.unreachable : EXIT.failed;
  }
}

/** node's parseArgs refusal as one line of cosmo's (B230): the flag, the
 * nearest one cosmo knows, and where the list is — not node's advice about
 * `--` and positionals, and not the whole help. */
function parseFailure(error: Error): string {
  const unknown = /^Unknown option '(-{1,2})([^']*)'/.exec(error.message);
  if (unknown !== null) {
    const near = nearestName(unknown[2], Object.keys(OPTIONS));
    return `cosmo: unknown option ${unknown[1]}${unknown[2]}${
      near === undefined ? '' : ` (did you mean --${near}?)`
    } — \`cosmo --help\` lists every option`;
  }
  return `cosmo: ${error.message} — \`cosmo --help\` lists every option`;
}

/** Failures that happen before a connection is up: the network's, the
 * driver's own timeout, and the server's refusals of a login — SQLSTATE
 * classes 08 (connection), 28 (authorization) and 3D (no such database),
 * plus 57P03 and 53300 (not accepting connections, too many). */
const CONNECT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CONNECT_TIMEOUT',
  '57P03',
  '53300',
]);

/** A failure as one line on stderr. A CliError already is one. The
 * database's refusal and the network's are operational facts, read as their
 * message and their code — they arrived as `cosmo: PostgresError: …` and
 * `cosmo: Error: connect ECONNREFUSED …`, which read like a crash inside
 * cosmo (backlog B72). Anything else is a bug and keeps its class name, which
 * is what a report of one needs. */
function report(command: string, error: unknown): string {
  if (error instanceof CliError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (!(error instanceof Error) || typeof code !== 'string') {
    // A backstop behind the URL checks (B156): whatever else echoes a
    // connection string, its password does not reach the terminal.
    return `cosmo: ${
      String(error).replaceAll(/(\/\/[^\s/@:]*):[^\s/@]*@/g, '$1:***@')
    }`;
  }
  return `cosmo ${command}: ${
    connecting(error) ? 'cannot connect to the database: ' : ''
  }${error.message}${error.message.includes(code) ? '' : ` (${code})`}`;
}

/** A failure to reach or log in to the database: exit 3 — and every
 * refusal the client calls a `ConnectionError` (B414), so the two agree. */
function connecting(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' &&
    (CONNECT_CODES.has(code) || /^(08|28|3D)/.test(code) ||
      refusedAtConnect(error));
}

/** What each invocation takes beyond `--url`, `--config` and `--help`: the
 * flags it reads, and how many positionals, its own name included. `migrate`
 * is split by subcommand, and plain `migrate` reads the pull and generate
 * flags its hand-off uses. */
export interface Invocation {
  flags: readonly string[];
  positionals: number;
}

const PULL_FLAGS = [
  'base',
  'entry',
  'import',
  'schema',
  'split',
  'no-scaffold',
] as const;

export const INVOCATIONS: ReadonlyMap<string, Invocation> = new Map([
  ['pull', { positionals: 1, flags: [...PULL_FLAGS, 'force'] }],
  ['generate', {
    positionals: 1,
    flags: [
      'base',
      'entry',
      'metadata',
      'classes',
      'import',
      'check',
      'publication',
    ],
  }],
  ['subscription-setup', {
    positionals: 1,
    flags: [
      'metadata',
      'publication',
      'narrow',
      'all-tables',
      'replica-identity-full',
      'tenant-key',
      'drop-slot',
      'prune',
    ],
  }],
  ['migrate', {
    positionals: 1,
    flags: [
      'dir',
      'dry-run',
      'repair',
      'allow-out-of-order',
      'no-pull',
      ...PULL_FLAGS,
      'metadata',
      'classes',
      'publication',
    ],
  }],
  ['migrate status', { positionals: 2, flags: ['dir'] }],
  ['migrate new', { positionals: 3, flags: ['dir'] }],
  ['migrate baseline', { positionals: 2, flags: ['dir', 'force'] }],
  ['migrate reset', {
    positionals: 2,
    flags: [
      'dir',
      'force',
      'database',
      'no-pull',
      ...PULL_FLAGS,
      'metadata',
      'classes',
      'publication',
    ],
  }],
  ['seed', { positionals: 2, flags: ['metadata'] }],
  ['relay', {
    positionals: 1,
    flags: [
      'publication',
      'listen',
      'slot',
      'token',
      'insecure-no-auth',
      'temporary',
      'replay-bytes',
      'socket-bytes',
      'tx-bytes',
      'ha',
      'acquire-interval',
      'grace',
      'takeover-grace',
      'stall-timeout',
      'step-down-hold',
      'ha-priority',
      'failback-after',
    ],
  }],
]);

/** Every command's: where the config is, and where the database is — a
 * command that opens no connection ignores `--url` as it ignores
 * `cosmo.json#url`. */
const GENERAL: ReadonlySet<string> = new Set([
  'url',
  'config',
  'help',
  'version',
]);

const MIGRATE_SUBCOMMANDS = ['status', 'new', 'baseline', 'reset'];

/** The invocation's name in `INVOCATIONS`; an unknown migrate subcommand is
 * refused here, before its flags are judged against the wrong table. */
function invocation(command: string, positionals: string[]): string {
  const sub = positionals[1];
  if (command !== 'migrate' || sub === undefined) return command;
  if (!MIGRATE_SUBCOMMANDS.includes(sub)) {
    throw new UsageError(
      `cosmo migrate: unknown subcommand '${sub}' (status, new, baseline, reset)`,
    );
  }
  return `migrate ${sub}`;
}

type Token = ReturnType<typeof parseCliArgs>['tokens'][number];

/** What a command line carries beyond its command (backlog B72): only the
 * flags that command reads, each single-value flag once, and no more
 * positionals than it takes. Every one of these used to be accepted and
 * ignored — `migrate --check` applied every pending file, a second `--url`
 * replaced the first, and `cosmo pull models` pulled as if the word were not
 * there. An unknown command has a message of its own, below. */
function checkInvocation(
  command: string,
  positionals: string[],
  tokens: Token[],
): void {
  const name = invocation(command, positionals);
  const spec = INVOCATIONS.get(name);
  if (spec === undefined) return;
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const option: { type: string; multiple?: boolean } =
      OPTIONS[token.name as keyof typeof OPTIONS];
    // A value flag given nothing (B418): `--drop-slot ""` reported the slot
    // "does not exist" at exit 0, `--import ""` wrote `from ''`, and an
    // empty path reached the file system as the directory. `--url` names
    // its own source when empty (connectionUrl).
    if (
      option.type === 'string' && token.name !== 'url' &&
      token.value?.trim() === ''
    ) {
      throw new UsageError(
        `cosmo ${name}: --${token.name} is blank — give it a value, or leave it out for its default`,
      );
    }
    if (option.type === 'string' && option.multiple !== true) {
      if (seen.has(token.name)) {
        throw new UsageError(
          `cosmo ${name}: --${token.name} given twice — pass it once`,
        );
      }
      seen.add(token.name);
    }
    if (GENERAL.has(token.name) || spec.flags.includes(token.name)) continue;
    const owners = [...INVOCATIONS]
      .filter(([, other]) => other.flags.includes(token.name))
      .map(([owner]) => owner);
    const list = owners.length === 1
      ? owners[0]
      : `${owners.slice(0, -1).join(', ')} and ${owners.at(-1)}`;
    throw new UsageError(
      `cosmo ${name}: --${token.name} is not a ${name} option (${list} ${
        owners.length === 1 ? 'takes' : 'take'
      } it)`,
    );
  }
  const extra = positionals[spec.positionals];
  if (extra !== undefined) {
    // `--replica-identity-full comments posts` — the spelling
    // docs/live-queries.md printed — reads `posts` as a positional, and the
    // table was left alone without a word.
    const at = tokens.indexOf(
      tokens.filter((token) => token.kind === 'positional')[spec.positionals],
    );
    const before = tokens[at - 1];
    const repeatable = before.kind === 'option' &&
      (OPTIONS[before.name as keyof typeof OPTIONS] as { multiple?: boolean })
          .multiple === true;
    throw new UsageError(
      `cosmo ${name}: unexpected argument '${extra}'${
        repeatable
          ? ` (--${before.name} takes one value — repeat it for each)`
          : ''
      }`,
    );
  }
}

type Values = ReturnType<typeof parseCliArgs>['values'];

function pullOptions(
  url: string,
  values: Values,
  config: CosmoConfig,
  dir: string,
): PullOptions {
  const basePath = values.base ??
    (config.models?.base !== undefined
      ? resolvePath(dir, config.models.base)
      : undefined);
  const entryPath = values.entry ??
    (config.models?.entry !== undefined
      ? resolvePath(dir, config.models.entry)
      : undefined);
  return {
    url,
    basePath,
    entryPath,
    split: values.split === true,
    scaffold: values['no-scaffold'] !== true,
    schemas: values.schema ?? [],
    exclude: [config.migrations?.table ?? DEFAULT_MIGRATIONS_TABLE],
    excludePatterns: config.pull?.exclude ?? [],
    importSource: values.import ?? config.import ?? 'cosmo',
    tenantKey: config.tenantKey,
    force: values.force === true,
    log: console.log,
    warn: console.error,
  };
}

/** What `migrate` does after its files (specs/migrations.md step 8), in two
 * parts. The publication reconcile is a database step: it runs after every
 * run, whether or not a file applied, `--no-pull` or not, with or without a
 * base file — so a re-run repairs a publication that a run which died after
 * its files left behind (B177). The pull hand-off runs when something
 * applied and `--no-pull` was not passed: `pull` as configured, then the
 * `generate --check` verdict. Each prints its failures; none changes the
 * exit code. */
class HandOff {
  readonly url: string;
  readonly values: Values;
  readonly config: CosmoConfig;
  readonly dir: string;
  /** The missing-artifact line was printed (by the reconcile). */
  told = false;

  constructor(url: string, values: Values, config: CosmoConfig, dir: string) {
    this.url = url;
    this.values = values;
    this.config = config;
    this.dir = dir;
  }

  get metadataPath(): string | undefined {
    return this.values.metadata ??
      (this.config.metadata !== undefined
        ? resolvePath(this.dir, this.config.metadata)
        : undefined);
  }

  get publication(): string | undefined {
    return this.values.publication ?? this.config.publication;
  }

  /** A fresh project has no artifact yet: the reconcile has nothing to load
   * and the check nothing to compare. Both used to run and fail — "cannot
   * load the metadata artifact", then "is stale" — for what is one missing
   * step (B137). True (and said once) when that is the case. */
  noArtifact(): boolean {
    const path = this.metadataPath;
    if (path === undefined || existsSync(path)) return false;
    if (!this.told) {
      console.log(
        `cosmo migrate: no metadata artifact yet (${path}) — run \`cosmo generate\`, then \`cosmo subscription-setup\``,
      );
      this.told = true;
    }
    return true;
  }

  /** A table the migration dropped and recreated has left a table-list
   * publication, and a running client cannot see that from the stream:
   * reconcile it, with the artifact the apps still run on, whenever the
   * project names a publication. Adding only (B221): that artifact is from
   * before the migration, so a table it renamed looks like one no model
   * covers. */
  async reconcile(): Promise<void> {
    const publication = this.publication;
    if (publication === undefined || this.noArtifact()) return;
    try {
      await subscriptionSetup({
        url: this.url,
        publication,
        metadataPath: this.metadataPath,
        replicaIdentityFull: [],
        log: console.log,
        signals: true,
        addOnly: true,
        project: this.config.project,
      });
    } catch (error) {
      console.log(
        `cosmo migrate: subscription-setup did not run: ${
          error instanceof CliError ? error.message : String(error)
        }`,
      );
    }
  }

  /** `pull` as configured, then the `generate --check` verdict. Without a
   * configured base file there is nothing to pull into; without an entry +
   * metadata path there is nothing to check; with tenant-key identities
   * still to provision, nothing worth checking yet. */
  async pull(): Promise<void> {
    const { url, values, config, dir } = this;
    const options = pullOptions(url, values, config, dir);
    if (options.basePath === undefined) {
      console.log(
        'cosmo migrate: no base file configured (models.base) — skipping pull',
      );
      return;
    }
    await pull(options);
    if (this.noArtifact()) return;
    const metadataPath = this.metadataPath;
    // The tenant-key identities are not in migrations/: until
    // subscription-setup sets them, the pull above cannot see them (nor the
    // unique an identity index adds), and a check would send the developer
    // to `generate` — baking the gap into the artifact (backlog B86). Name
    // the order that closes it, and the config key the user wrote (B317).
    const tenantKey = replicaTenantKey(config);
    const pending = tenantKey === undefined
      ? []
      : await pendingTenantKey(url, tenantKey.column);
    if (tenantKey !== undefined && pending.length > 0) {
      console.log(
        `cosmo migrate: ${
          pending.join(', ')
        }: no tenant-key replica identity yet (${tenantKey.key} = ${tenantKey.column}), so the pull read the schema without it — run \`cosmo subscription-setup\`, then \`cosmo pull\` and \`cosmo generate\` (generate --check skipped)`,
      );
      return;
    }
    if (options.entryPath === undefined || metadataPath === undefined) {
      console.log(
        'cosmo migrate: no entry file or metadata path configured — skipping ' +
          'generate --check',
      );
      return;
    }
    const { generate } = await loadGenerate();
    try {
      generate({
        entryPath: options.entryPath,
        basePath: options.basePath,
        metadataPath,
        classesPath: values.classes ??
          (config.classes !== undefined
            ? resolvePath(dir, config.classes)
            : undefined),
        check: true,
        importSource: options.importSource,
        // The artifact records the configured name (backlog B48); a check
        // without it re-derives a different JSON and calls a current
        // artifact stale (backlog B84).
        publication: this.publication,
        tenantKey: config.tenantKey,
        log: console.log,
        warn: console.error,
      });
    } catch (error) {
      console.log(
        `cosmo migrate: generate --check did not run: ${
          (error as Error).message
        }`,
      );
    }
  }
}

/** A positive integer flag, or undefined when absent. */
function byteFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new UsageError(`cosmo relay: ${flag} must be a positive integer`);
  }
  return parsed;
}

/** A duration flag: a positive integer of milliseconds no longer than a
 * timer runs (B385). */
function msFlag(
  value: string | undefined,
  flag: string,
  min?: number,
): number | undefined {
  const parsed = min === undefined
    ? byteFlag(value, flag)
    : integerFlag(value, flag, min);
  if (parsed !== undefined && parsed > MAX_TIMER_MS) {
    throw new UsageError(`cosmo relay: ${flag} must be ${TIMER_BOUND}`);
  }
  return parsed;
}

/** An integer flag with an optional floor: `--ha-priority` takes an
 * integer of either sign (a negative one is "never lead if anyone else
 * can"; `priorityFlag` bounds it),
 * `--failback-after` a non-negative one where 0 disables failback
 * (specs/relay-ha.md "Preference and failback"). */
function integerFlag(
  value: string | undefined,
  flag: string,
  min?: number,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new UsageError(`cosmo relay: ${flag} must be an integer`);
  }
  if (min !== undefined && parsed < min) {
    throw new UsageError(
      `cosmo relay: ${flag} must be an integer of at least ${min}`,
    );
  }
  return parsed;
}

/** `--ha-priority`: an integer of up to nine digits, either sign (B417) —
 * the widest an HA advertisement carries. */
function priorityFlag(value: string | undefined): number | undefined {
  const parsed = integerFlag(value, '--ha-priority');
  if (parsed !== undefined && Math.abs(parsed) > MAX_PRIORITY) {
    throw new UsageError(
      `cosmo relay: --ha-priority must be an integer from -${MAX_PRIORITY} to ${MAX_PRIORITY}`,
    );
  }
  return parsed;
}

/** Every flag the CLI knows; `parseArgs` refuses the rest in strict mode.
 * `checkInvocation` reads each one's type to find a single-value flag given
 * twice, which `parseArgs` resolves by keeping the last. This table, the
 * invocations and the exit codes are held to docs/compatibility.md by
 * `tests/unit/surface_test.ts` (B420). */
export const OPTIONS = {
  url: { type: 'string' },
  config: { type: 'string' },
  base: { type: 'string' },
  entry: { type: 'string' },
  metadata: { type: 'string' },
  classes: { type: 'string' },
  import: { type: 'string' },
  schema: { type: 'string', multiple: true },
  split: { type: 'boolean' },
  'no-scaffold': { type: 'boolean' },
  check: { type: 'boolean' },
  publication: { type: 'string' },
  narrow: { type: 'boolean' },
  'all-tables': { type: 'boolean' },
  'replica-identity-full': { type: 'string', multiple: true },
  'tenant-key': { type: 'string' },
  'drop-slot': { type: 'string' },
  prune: { type: 'boolean' },
  dir: { type: 'string' },
  'dry-run': { type: 'boolean' },
  repair: { type: 'boolean' },
  'allow-out-of-order': { type: 'boolean' },
  'no-pull': { type: 'boolean' },
  force: { type: 'boolean' },
  database: { type: 'boolean' },
  listen: { type: 'string' },
  slot: { type: 'string' },
  token: { type: 'string' },
  'insecure-no-auth': { type: 'boolean' },
  temporary: { type: 'boolean' },
  'replay-bytes': { type: 'string' },
  'socket-bytes': { type: 'string' },
  'tx-bytes': { type: 'string' },
  ha: { type: 'boolean' },
  'acquire-interval': { type: 'string' },
  grace: { type: 'string' },
  'takeover-grace': { type: 'string' },
  'stall-timeout': { type: 'string' },
  'step-down-hold': { type: 'string' },
  'ha-priority': { type: 'string' },
  'failback-after': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: OPTIONS,
  });
}

if (isMain(import.meta)) {
  const exitCode = await main(getArgs());
  if (exitCode !== 0) exit(exitCode);
}
