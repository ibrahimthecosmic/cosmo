// `cosmo relay` (specs/relay.md "Step 2"): one process per database owns
// one durable replication slot, decodes the stream once with the fork's
// `subscribe_raw` + `subscribe_tables`, and fans each committed transaction
// out over WebSocket to the app instances watching a table it touched. The
// core (src/relay/mod.ts) is runtime-agnostic; this file is the wiring:
// config, the start-time checks, the replication subscription, the
// listener, and an orderly shutdown.
import postgres from 'postgres';
import { CliError } from './config.ts';
import { Relay } from '../relay/mod.ts';
import type { Parser } from '../client/wire.ts';
import { type Listener, serve } from '../runtime/serve.ts';
import { onTerminate } from '../runtime/env.ts';

export const RELAY_DEFAULTS = {
  listen: '127.0.0.1:7433',
  replayBytes: 64 * 1024 * 1024,
  socketBytes: 8 * 1024 * 1024,
};

export interface RelayCommandOptions {
  url: string;
  publication: string;
  /** `host:port`; port 0 binds a free one. */
  listen: string;
  /** The durable slot; `temporary` makes it the fork's temporary slot
   * instead (development). */
  slot: string;
  temporary: boolean;
  /** The shared secret, already resolved from its `env:` reference; null
   * only with `insecureNoAuth`, which then requires a loopback `listen`. */
  token: string | null;
  insecureNoAuth: boolean;
  replayBytes: number;
  socketBytes: number;
  log: (line: string) => void;
  /** Test knobs (specs/relay.md "Filtering and the position watermark"). */
  positionDelayMs?: number;
  lingerMs?: number;
  graceMs?: number;
}

export interface RelayHandle {
  hostname: string;
  port: number;
  /** The slot streaming (the fork's temporary name when `temporary`). */
  slot: string;
  relay: Relay;
  /** Sockets closed, listener down, consumer released, pool ended. */
  close(): Promise<void>;
}

const SLOT_NAME = /^[a-z0-9_]{1,63}$/;

/** `host:port` (IPv6 in brackets) → the parts, or a CliError. */
export function parseListen(
  listen: string,
): { hostname: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(listen);
  if (match === null) {
    throw new CliError(
      `cosmo relay: --listen must be host:port, got "${listen}"`,
    );
  }
  const hostname = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  const port = Number(match[2]);
  if (port > 65535) {
    throw new CliError(`cosmo relay: port ${match[2]} is out of range`);
  }
  return { hostname, port };
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** Start the relay: every check the spec lists, then the stream, then the
 * listener. Rejects (CliError) on configuration errors, a missing
 * publication, a held slot, or a bind failure; never exits on stream loss
 * afterwards. */
export async function startRelay(
  options: RelayCommandOptions,
): Promise<RelayHandle> {
  const { hostname, port } = parseListen(options.listen);
  if (options.token === null) {
    if (!options.insecureNoAuth) {
      throw new CliError(
        'cosmo relay: no token — set cosmo.json relay.token to an env: reference (or pass --token env:NAME), or pass --insecure-no-auth to run unauthenticated on loopback',
      );
    }
    if (!isLoopback(hostname)) {
      throw new CliError(
        `cosmo relay: --insecure-no-auth is only allowed on a loopback listen address, not "${hostname}"`,
      );
    }
  }
  if (!options.temporary && !SLOT_NAME.test(options.slot)) {
    throw new CliError(
      `cosmo relay: slot "${options.slot}" is not a valid replication slot name — use lowercase letters, digits and underscores, 1–63 characters`,
    );
  }
  // The instance comes first so the relay can borrow its parser table: a
  // matching connection's values are canonicalized with the very functions
  // the app uses (specs/relay-matching.md). The decode-union closure reads
  // `relay` lazily — it is only called once the stream runs.
  // The union predicate is installed once the relay exists; nothing calls
  // it before the stream runs.
  let watches: (schema: string, table: string) => boolean = () => false;
  const sql = postgres(options.url, {
    max: 1,
    prepare: false,
    publications: options.publication,
    subscribe_raw: true,
    // The decode union: only what some connection watches is ever decoded;
    // asked per change, so a table joining the union counts from its next
    // change on.
    subscribe_tables: (schema: string, table: string) => watches(schema, table),
  });
  const relay = new Relay({
    slot: options.temporary ? '(temporary)' : options.slot,
    token: options.token,
    replayBytes: options.replayBytes,
    socketBytes: options.socketBytes,
    positionDelayMs: options.positionDelayMs,
    lingerMs: options.lingerMs,
    graceMs: options.graceMs,
    log: options.log,
    parsers: (sql.options as unknown as {
      parsers: Readonly<Record<number, Parser>>;
    }).parsers,
  });
  watches = (schema, table) => relay.watches(schema, table);
  try {
    const publications = await sql`
      select 1 from pg_publication where pubname = ${options.publication}
    `;
    if (publications.length === 0) {
      throw new CliError(
        `cosmo relay: publication "${options.publication}" does not exist in this database — run \`cosmo subscription-setup --publication ${options.publication}\` once`,
      );
    }
    let position: string;
    if (options.temporary) {
      position = await currentPosition(sql);
    } else {
      const slots = await sql<
        { activePid: number | null; lsn: string | null }[]
      >`
        select active_pid as "activePid",
               coalesce(confirmed_flush_lsn, restart_lsn)::text as lsn
        from pg_replication_slots where slot_name = ${options.slot}
      `;
      if (slots.length > 0 && slots[0].activePid !== null) {
        throw new CliError(
          `cosmo relay: replication slot "${options.slot}" is already streaming to pid ${
            slots[0].activePid
          } — another relay is running on it; stop it, or configure a different relay.slot`,
        );
      }
      // deno-coverage-ignore-start -- a slot row without a position exists
      // only for the instant between CREATE_REPLICATION_SLOT and its first
      // confirmation, which no sequencing can time
      position = slots.length > 0 && slots[0].lsn !== null
        ? slots[0].lsn
        : await currentPosition(sql);
      // deno-coverage-ignore-stop
    }
    relay.start(position);
    const handle = await sql.subscribe(
      'transaction',
      (changes, info) => relay.consume(changes, info),
      (info) => relay.streamUp(info),
      (error) => relay.streamLost(error),
      options.temporary ? undefined : { slot: options.slot },
    );
    let listener: Listener;
    try {
      listener = await serve({
        hostname,
        port,
        route: (request) => relay.route(request),
        accept: (socket) => relay.connect(socket),
      });
    } catch (error) {
      handle.unsubscribe();
      throw new CliError(
        `cosmo relay: cannot listen on ${options.listen}: ${
          (error as Error).message
        }`,
      );
    }
    options.log(
      `cosmo relay: started listen=${listener.hostname}:${listener.port} slot=${handle.slot} publication=${options.publication} auth=${
        options.token === null ? 'none' : 'token'
      }`,
    );
    // The position the stream confirms moves without a transaction (the
    // fork confirms keepalives on a quiet stream); connections learn it on
    // the watermark cadence so their resume points stay valid across a relay
    // restart. No statement: the fork's handle reports it.
    const poll = setInterval(() => {
      if (handle.position !== null) relay.advance(handle.position);
    }, options.positionDelayMs ?? 5000);
    let closing: Promise<void> | undefined;
    return {
      hostname: listener.hostname,
      port: listener.port,
      slot: handle.slot,
      relay,
      close: () => {
        closing ??= (async () => {
          clearInterval(poll);
          relay.close(handle.position);
          await listener.close();
          handle.unsubscribe();
          await sql.end();
          options.log('cosmo relay: stopped');
        })();
        return closing;
      },
    };
  } catch (error) {
    await sql.end();
    throw error;
  }
}

async function currentPosition(
  sql: ReturnType<typeof postgres>,
): Promise<string> {
  const rows = await sql<{ lsn: string }[]>`
    select pg_current_wal_lsn()::text as lsn
  `;
  return rows[0].lsn;
}

/** The command: run until SIGINT/SIGTERM, then shut down in order. */
export async function relay(options: RelayCommandOptions): Promise<number> {
  const handle = await startRelay(options);
  const signal = await onTerminate();
  options.log(`cosmo relay: ${signal} — shutting down`);
  await handle.close();
  return 0;
}
