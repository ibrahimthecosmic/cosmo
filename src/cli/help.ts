// The command line's help (B431): `cosmo --help` lists the commands, and
// `cosmo <command> --help` prints one command's usage, its options and an
// example — a few hundred bytes, where every command's options in one text
// (~8 KB) was what an agent asking about one command paid for. A command's
// options are the flags main.ts#INVOCATIONS accepts for it, so the help
// cannot list a flag the command refuses or miss one it reads.

/** One command's page: what follows `cosmo`, what it does, one example, the
 * guide part that explains it. */
interface Page {
  usage: string;
  does: string;
  example: string;
  guide: string;
  /** Extra lines after the options (migrate's subcommands). */
  more?: string;
}

const PAGES: Readonly<Record<string, Page>> = {
  pull: {
    usage: 'pull [options]',
    does:
      'Introspect the database and (re)write the generated base interfaces and the introspection cache.',
    example: 'cosmo pull --schema public',
    guide: 'docs/schema-workflow/cosmo-pull.md',
  },
  generate: {
    usage: 'generate [options]',
    does:
      "Write the metadata artifact the client runs on, from the entry file's model interfaces.",
    example: 'cosmo generate --check   # CI: exit 1 when the artifact is stale',
    guide: 'docs/schema-workflow/cosmo-generate.md',
  },
  'subscription-setup': {
    usage: 'subscription-setup [options]',
    does:
      "Reconcile the live queries' publication with the model tables and set the replica identities they need.",
    example: 'cosmo subscription-setup --replica-identity-full comments',
    guide: 'docs/live-queries/prerequisites.md',
  },
  migrate: {
    usage: 'migrate [options]',
    does:
      'Apply pending SQL migration files, reconcile the publication, then pull and report artifact drift.',
    example: 'cosmo migrate --dry-run',
    guide: 'docs/migrations/loop.md',
    more: `Subcommands (\`cosmo migrate <subcommand> --help\`):
  status            list applied, pending and modified files
  new <name>        scaffold a timestamped migration file
  baseline          record every file as applied without running it
  reset             rebuild a development database from the files`,
  },
  'migrate status': {
    usage: 'migrate status [options]',
    does:
      'List applied, pending and modified migration files; exit 1 when anything is pending or modified.',
    example: 'cosmo migrate status',
    guide: 'docs/migrations/teams.md',
  },
  'migrate new': {
    usage: 'migrate new <name> [options]',
    does:
      'Scaffold a timestamped migration file, <dir>/<timestamp>_<name>.sql.',
    example: 'cosmo migrate new add_likes',
    guide: 'docs/migrations/loop.md',
  },
  'migrate baseline': {
    usage: 'migrate baseline [options]',
    does:
      'Record every migration file as applied without running it: adopting a database that already has the schema.',
    example: 'cosmo migrate baseline',
    guide: 'docs/migrations/ledger.md',
  },
  'migrate reset': {
    usage: 'migrate reset [options]',
    does:
      'Drop every schema (or the database), apply every file, then seed: a development database rebuilt from this checkout.',
    example: 'cosmo migrate reset --database',
    guide: 'docs/migrations/teams.md',
  },
  seed: {
    usage: 'seed [file] [options]',
    does:
      'Run a seed module against a client built from the config (file default: config seed).',
    example: 'cosmo seed src/seed.ts',
    guide: 'docs/seeding.md',
  },
  relay: {
    usage: 'relay [options]',
    does:
      'Own one replication slot and fan its transactions out to app instances over WebSocket (config: relay).',
    example: 'cosmo relay --token env:COSMO_RELAY_TOKEN',
    guide: 'docs/relay/running.md',
  },
};

/** A flag's argument and what it does — by invocation where commands read
 * it differently, `*` otherwise. */
interface FlagText {
  arg?: string;
  text: Readonly<Record<string, string>>;
}

const FLAGS: Readonly<Record<string, FlagText>> = {
  url: {
    arg: '<postgres-url>',
    text: { '*': 'connection URL (default: config url, $DATABASE_URL)' },
  },
  config: {
    arg: '<path>',
    text: { '*': 'config file (default: cosmo.json, searched upward)' },
  },
  base: {
    arg: '<path>',
    text: { '*': 'generated base file (config: models.base)' },
  },
  entry: {
    arg: '<path>',
    text: { '*': 'your entry file (config: models.entry)' },
  },
  import: {
    arg: '<specifier>',
    text: { '*': "import specifier for cosmo's types (default: cosmo)" },
  },
  schema: {
    arg: '<name>',
    text: { '*': 'introspect only this schema (repeatable; default: all)' },
  },
  split: { text: { '*': 'one file per model, plus a barrel' } },
  'no-scaffold': { text: { '*': 'do not scaffold the entry file' } },
  metadata: {
    arg: '<path>',
    text: {
      generate:
        'the artifact to write, a .ts module with its .json data beside it (config: metadata)',
      '*': 'the metadata artifact (config: metadata)',
    },
  },
  classes: {
    arg: '<path>',
    text: {
      '*': 'also emit framework-neutral shape classes (config: classes)',
    },
  },
  check: {
    text: {
      'subscription-setup':
        'report whether live queries can stream here: exit 1 on a gap; changes nothing',
      '*': 'verify the artifact is current: exit 1 on drift instead of writing',
    },
  },
  publication: {
    arg: '<name>',
    text: {
      generate:
        'publication name, recorded so the client reads the same one (config: publication; default: cosmo)',
      '*': 'publication name (config: publication; default: cosmo)',
    },
  },
  narrow: {
    text: {
      '*':
        'recreate an existing FOR ALL TABLES publication as the model table list',
    },
  },
  'all-tables': {
    text: {
      '*':
        'create a FOR ALL TABLES publication instead (no metadata artifact needed)',
    },
  },
  'replica-identity-full': {
    arg: '<table>',
    text: { '*': 'set REPLICA IDENTITY FULL on the table (repeatable)' },
  },
  'tenant-key': {
    arg: '<column>',
    text: {
      '*':
        'on every table carrying the column, REPLICA IDENTITY USING INDEX over (pk…, column); with --check, the tables still lacking it (config: tenantKey)',
    },
  },
  'drop-slot': {
    arg: '<name>',
    text: {
      '*':
        'drop a durable replication slot and do nothing else; errors while it is active',
    },
  },
  prune: {
    text: {
      '*':
        'drop every table no model of this artifact covers, even one another project recorded wanting',
    },
  },
  dir: {
    arg: '<path>',
    text: {
      '*': 'migrations directory (config: migrations.dir; default: migrations)',
    },
  },
  'dry-run': { text: { '*': 'list what would run; apply nothing' } },
  repair: { text: { '*': 're-record the checksums of modified files' } },
  'allow-out-of-order': {
    text: { '*': 'apply pending files that sort before an applied one' },
  },
  'no-pull': {
    text: {
      '*':
        'skip the pull + generate --check hand-off (the publication reconcile still runs)',
    },
  },
  force: {
    text: {
      pull: 'replace an introspection cache a newer cosmo wrote',
      'migrate baseline': 'allow a ledger that already has rows',
      'migrate reset':
        'reset a database not on this machine, or one whose ledger another project shares',
    },
  },
  database: {
    text: {
      '*': 'drop and create the database itself instead of its schemas',
    },
  },
  listen: {
    arg: '<host:port>',
    text: {
      '*': 'listen address (config: relay.listen; default: 127.0.0.1:7433)',
    },
  },
  slot: {
    arg: '<name>',
    text: {
      '*':
        'the durable slot (config: relay.slot; default: cosmo_relay_<publication>)',
    },
  },
  token: {
    arg: 'env:<NAME>',
    text: {
      '*':
        "the shared secret's environment variable (config: relay.token); required unless --insecure-no-auth",
    },
  },
  'insecure-no-auth': {
    text: { '*': 'run without a token — only with a loopback --listen' },
  },
  temporary: { text: { '*': 'a temporary slot (development)' } },
  'replay-bytes': {
    arg: '<n>',
    text: {
      '*': 'replay buffer cap (config: relay.replayBytes; default: 64 MiB)',
    },
  },
  'socket-bytes': {
    arg: '<n>',
    text: {
      '*':
        'per-connection backlog cap (config: relay.socketBytes; default: 8 MiB)',
    },
  },
  'tx-bytes': {
    arg: '<n>',
    text: {
      '*':
        'what one transaction may buffer before its tables are sent as whole-table marks (config: relay.txBytes; default: 4 MiB)',
    },
  },
  ha: {
    text: {
      '*':
        'stand by while the slot is held and take it over when it clears, instead of exiting (config: relay.ha)',
    },
  },
  'acquire-interval': {
    arg: '<ms>',
    text: {
      '*':
        'how often a standby polls for the slot (config: relay.acquireInterval; default: 1000)',
    },
  },
  grace: {
    arg: '<ms>',
    text: {
      '*':
        'decode-everything window at start (config: relay.grace; default: 2000)',
    },
  },
  'takeover-grace': {
    arg: '<ms>',
    text: {
      '*':
        'the same window after a takeover (config: relay.takeoverGrace; default: 10000)',
    },
  },
  'stall-timeout': {
    arg: '<ms>',
    text: {
      '*':
        'how long a leader with no stream keeps serving before it demotes (config: relay.stallTimeout; default: 30000)',
    },
  },
  'step-down-hold': {
    arg: '<ms>',
    text: {
      '*':
        'how long a process that stepped down leaves the slot alone (config: relay.stepDownHold; default: 10000)',
    },
  },
  'ha-priority': {
    arg: '<n>',
    text: {
      '*':
        'standing among an --ha set, higher wins (config: relay.priority; default: 0)',
    },
  },
  'failback-after': {
    arg: '<ms>',
    text: {
      '*':
        'how long a better-placed standby must stand before this process hands the slot over; 0 disables (config: relay.failbackAfter; default: 30000)',
    },
  },
};

/** The flags `migrate` reads only to pass on to the pull and generate
 * --check it runs after the files: one line, not a copy of their help. */
const HAND_OFF: Readonly<Record<string, readonly string[]>> = {
  pull: ['base', 'entry', 'import', 'schema', 'split', 'no-scaffold'],
  generate: ['metadata', 'classes'],
};
const HANDED_ON = new Set(Object.values(HAND_OFF).flat());
const HANDS_OFF = new Set(['migrate', 'migrate reset']);

const WIDTH = 80;
const LABEL = 24;

/** `text` wrapped to WIDTH, every line after the first indented by `indent`. */
function wrap(text: string, indent: number, first: number): string {
  const lines: string[] = [];
  let line = '';
  let room = WIDTH - first;
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > room) {
      lines.push(line);
      line = word;
      room = WIDTH - indent;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  lines.push(line);
  return lines.join(`\n${' '.repeat(indent)}`);
}

function option(label: string, text: string): string {
  const head = `  ${label}`;
  if (head.length + 2 > LABEL) {
    return `${head}\n${' '.repeat(LABEL)}${wrap(text, LABEL, LABEL)}`;
  }
  return `${head.padEnd(LABEL)}${wrap(text, LABEL, LABEL)}`;
}

function flagLine(invocation: string, flag: string): string {
  const entry = FLAGS[flag];
  const text = entry?.text[invocation] ?? entry?.text['*'];
  if (entry === undefined || text === undefined) {
    throw new Error(
      `cosmo: the help has no text for --${flag} (${invocation})`,
    );
  }
  return option(
    entry.arg === undefined ? `--${flag}` : `--${flag} ${entry.arg}`,
    text,
  );
}

/** The hand-off's flags, by the command whose help explains them. */
function handOffLine(flags: readonly string[]): string {
  const of = (command: string) =>
    HAND_OFF[command].filter((flag) => flags.includes(flag)).map((flag) =>
      `--${flag}`
    ).join(', ');
  return wrap(
    `The pull and generate --check that follow the files also take pull's ${
      of('pull')
    } and generate's ${
      of('generate')
    } (\`cosmo pull --help\`, \`cosmo generate --help\`).`,
    0,
    0,
  );
}

/** One command's help: `invocation` is a key of main.ts#INVOCATIONS, and
 * `flags` the flags it accepts. */
export function commandHelp(
  invocation: string,
  flags: readonly string[],
): string {
  const page = PAGES[invocation];
  if (page === undefined) {
    throw new Error(`cosmo: the help has no page for '${invocation}'`);
  }
  const handsOff = HANDS_OFF.has(invocation);
  return [
    `Usage: cosmo ${page.usage}`,
    '',
    wrap(page.does, 0, 0),
    '',
    'Options:',
    ...flags.filter((flag) => !handsOff || !HANDED_ON.has(flag)).map((flag) =>
      flagLine(invocation, flag)
    ),
    flagLine(invocation, 'url'),
    flagLine(invocation, 'config'),
    ...(handsOff ? ['', handOffLine(flags)] : []),
    ...(page.more === undefined ? [] : ['', page.more]),
    '',
    'Example:',
    `  ${page.example}`,
    '',
    `Guide: ${page.guide} (in the package)`,
    '',
  ].join('\n');
}

/** `cosmo --help`: the commands, one line each, and what every command
 * takes. */
export const OVERVIEW = `cosmo — type-first Postgres ORM for TypeScript

Usage: cosmo <command> [options]

Commands:
  pull                  introspect the database into the base interfaces
  generate              write the metadata artifact the client runs on
  subscription-setup    reconcile the live queries' publication
  migrate               apply pending migration files, then pull
                        (subcommands: status, new, baseline, reset)
  seed [file]           run a seed module against a client
  relay                 fan one replication slot out to app instances

\`cosmo <command> --help\` prints one command's options and an example.

Every command takes:
${option('--url <postgres-url>', FLAGS.url.text['*'])}
${option('--config <path>', FLAGS.config.text['*'])}
${option('-h, --help', "this help, or a command's beside it")}
${option('-v, --version', "print cosmo's version")}

Exit codes:
  0    done
  1    the check found something: migrate status (pending, modified, …),
       generate --check (stale or missing artifact),
       subscription-setup --check (not ready for live queries)
  2    usage or configuration error: an unknown command or flag, a bad
       value, cosmo.json, a path or URL not configured
  3    could not reach the database
  4    the command ran and failed (a migration statement, a seed, …)
  130  interrupted (SIGINT / SIGTERM)
`;
