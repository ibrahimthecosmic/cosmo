// The live engine's transport seam (specs/relay.md "The client in relay
// mode"): where committed transactions come from. `DirectTransport` is the
// fork's replication stream on the client's own slot (specs/subscriptions.md
// "Transport"); `RelayTransport` (relay.ts) is a WebSocket to `cosmo relay`.
// The engine sees one shape — per-transaction change iterables, one
// `subscribed` per (re)connect, one `lost` per failure, and `watch` for the
// tables it indexes — and does not know which it has.
import type {
  Sql,
  SubscribeInfo,
  SubscriptionHandle,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import { CosmoError } from './errors.ts';
import { parseLsn } from './replicas.ts';
import type { WireRegistration } from './registration.ts';
import { parseChanges, type Parser, type WireMark } from './wire.ts';

/** What a transport calls back into. */
export interface TransportSink {
  /** One committed transaction (specs/subscriptions.md "Transport").
   * `marks` are the verdicts a matching relay already reached for this
   * transaction (specs/relay-matching.md); the changes are then only the
   * ones it left for the app to match, and both merge into one per-xid
   * buffer. */
  consume(
    changes: AsyncIterable<TransactionChange>,
    info: TransactionInfo,
    marks?: readonly WireMark[],
  ): Promise<void>;
  /** The stream is (re-)established; `resumed` says whether history was
   * kept across a reconnect (specs/durable-slots.md "Reconnect semantics"). */
  subscribed(info: { resumed: boolean }): void;
  /** The stream failed; reported once per outage by the sink. `message`
   * replaces the sink's own wording, for an outage that is not this
   * transport's connection — a relay whose own replication stream is down
   * (specs/relay-ha.md "Demotion"), where the socket is fine and nothing
   * is reconnecting. */
  lost(error: Error, message?: string): void;
  /** History is gone without a reconnect (the relay's `reset` frame). */
  reset(): void;
  /** What the transport and its peer agreed on, per (re)connect
   * (specs/relay-membership.md "Negotiation"): `membership` says whether
   * the peer takes dynamic key sets, which decides how registrations are
   * encoded from here on. A transport that negotiates nothing never calls
   * it. */
  negotiated(caps: { membership: boolean }): void;
}

export interface Transport {
  /** Wording for the sink's outage message. */
  readonly kind: 'replication stream' | 'relay connection';
  /** Synchronous configuration checks, run before anything touches the
   * database; throws a CosmoError naming the fix. */
  check(): void;
  /** Establish the stream the first time; rejects on a configuration error
   * (the sink reports it and retries the setup on the next subscribe). */
  start(sink: TransportSink): Promise<void>;
  /** The engine's table set changed. Returns a promise when the caller must
   * wait before a first read on `added` can trust the stream (the relay's
   * `watching` acknowledgement), null when nothing needs waiting for. */
  watch(
    added: readonly string[],
    removed: readonly string[],
  ): Promise<void> | null;
  /** Publish one subscription's registration (specs/relay-matching.md).
   * Returns a promise the first read waits for — the relay must hold the
   * registration before a transaction it should mark can arrive — or null
   * when there is nothing to wait for (a transport that does not match, a
   * relay that declined, a disconnected socket whose `hello` will carry
   * it). Absent on transports that never match. */
  register?(sub: number, tables: WireRegistration): Promise<void> | null;
  /** The subscription is gone. */
  deregister?(sub: number): void;
  /** Milliseconds since the stream last delivered anything, keepalives and
   * heartbeats included (B306), on the monotonic clock; null before it is
   * first established. */
  quietMs(): number | null;
  stop(): void;
}

/** A publication name the replication stream reads back as written. The
 * fork puts it in `START_REPLICATION`'s `publication_names` unquoted
 * (`../postgres` src/subscribe.js), where Postgres splits the list at commas
 * and folds each name to lower case — while every statement cosmo issues
 * about it quotes it or binds it. A name the two readings disagree on passed
 * every check and then streamed nothing: `MyPub` was looked for as `mypub`
 * and the fork reconnected forever, `a,b` was looked for as `a`, and a quote
 * ended the option's string (backlog B72, probed on PG 16). The fork's own
 * slot-name rule is exactly the set both readings agree on, and 63 is
 * Postgres's identifier limit, past which CREATE truncates the name. */
const PUBLICATION_NAME = /^[a-z0-9_]{1,63}$/;

/** Whether the stream can read `name`. Every place a publication name
 * enters — `createClient`, the artifact, `cosmo.json`, `--publication` —
 * asks this and refuses with `PUBLICATION_RULE`. */
export function isPublicationName(name: unknown): name is string {
  return typeof name === 'string' && PUBLICATION_NAME.test(name);
}

/** The refusal's predicate, after `<where> "<name>"`. */
export const PUBLICATION_RULE =
  'is not a name the replication stream can read: use lowercase letters, digits and underscores, 1–63 characters';

/** The fork's stream on this client's own slot. */
export class DirectTransport implements Transport {
  readonly kind = 'replication stream';
  private readonly sql: Sql;
  private readonly publication: string;
  private readonly slot: string | null;
  private handle: SubscriptionHandle | undefined;
  private stopped = false;
  /** The end LSN of the newest transaction the engine finished with — on a
   * durable slot, the furthest point the slot can have confirmed. */
  private applied: bigint | null = null;

  constructor(sql: Sql, publication: string, slot: string | null) {
    this.sql = sql;
    this.publication = publication;
    this.slot = slot;
  }

  /** A hand-constructed postgres() instance must carry the publication the
   * stream reads. */
  check(): void {
    const { publication } = this;
    const configured =
      (this.sql.options as unknown as { publications?: unknown }).publications;
    if (configured !== publication) {
      throw new CosmoError({
        reason: 'server-setup',
        message:
          `cosmo: live queries need the replication stream to read publication "${publication}", but the postgres() instance was configured with \`publications: ${
            JSON.stringify(configured)
          }\` — construct it with \`publications: '${publication}'\`, or hand createClient the connection URL instead`,
      });
    }
  }

  async start(sink: TransportSink): Promise<void> {
    const { slot } = this;
    if (slot !== null) {
      // One consumer per slot (specs/durable-slots.md "Lifecycle"): the
      // fork would hit the server's "slot is active" on START_REPLICATION
      // and retry it forever — say it once, here, with the holder.
      const holders = await this.sql`
        select active_pid from pg_replication_slots
        where slot_name = ${slot} and active_pid is not null
      `;
      if (holders.length > 0) {
        throw new CosmoError({
          reason: 'server-setup',
          message:
            `cosmo: replication slot "${slot}" is already streaming to pid ${
              String(holders[0].active_pid)
            } — each client instance needs its own slot; stop that consumer or configure a different subscribe.slot (specs/durable-slots.md)`,
        });
      }
    }
    // The consumer's promise is the fork's ack (specs/durable-slots.md "Ack
    // discipline"): consume() places every stale mark before it resolves,
    // so a durable slot never advances past a transaction we have not
    // marked. Nothing else is needed for that guarantee.
    // An instance cosmo built streams raw text (`subscribe_raw`) and parses
    // it here, so level 2 can compare the images' wire text (backlog B101);
    // a caller's instance parses in the fork and compares parsed carriers.
    const options = this.sql.options as unknown as {
      subscribe_raw: boolean;
      parsers: Readonly<Record<number, Parser>>;
    };
    const parse = options.subscribe_raw
      ? (changes: AsyncIterable<TransactionChange>) =>
        parseChanges(changes, options.parsers)
      : (changes: AsyncIterable<TransactionChange>) => changes;
    const handle = await this.sql.subscribe(
      'transaction',
      (changes, info) =>
        sink.consume(parse(changes), info).then(() => this.handled(info)),
      (info) => sink.subscribed(this.verdict(info)),
      (error) => sink.lost(error),
      slot === null ? undefined : { slot },
    );
    // stop() ran while the transport was coming up (an instance client that
    // disconnected at once): release the consumer the fork just registered.
    if (this.stopped) {
      handle.unsubscribe();
      return;
    }
    this.handle = handle;
  }

  private handled(info: TransactionInfo): void {
    // deno-coverage-ignore-start -- the fork hands the consumer a
    // transaction only once it committed, with its end LSN set.
    if (info.end === null) return;
    // deno-coverage-ignore-stop
    const end = parseLsn(info.end);
    if (this.applied === null || end > this.applied) this.applied = end;
  }

  /** Whether a resumed durable slot really kept the history this consumer
   * saw (B340). A database restored from a snapshot, or a standby promoted
   * behind the primary, keeps its slot at an older position: the stream
   * resumes, and every new transaction reuses an xid the subscriptions'
   * snapshots already count as visible, so each is deduped and every live
   * query freezes on rows that no longer exist. The fork has just read the
   * slot's confirmed position (`handle.position`) for this connect; one
   * below the last commit this consumer applied means history was
   * rewound, and the stream is "not resumed" — every subscription
   * refreshes once, on snapshots taken from the restored database. An ack
   * the server had not yet received when the stream dropped reads the
   * same, and costs one refresh: the check leans toward resetting. */
  private verdict(info: SubscribeInfo): SubscribeInfo {
    if (!info.resumed || this.applied === null) return info;
    // deno-coverage-ignore-start -- something was applied, so start()
    // returned its handle, and a resumed reconnect runs on an established
    // stream, whose handle has a position.
    const position = this.handle?.position ?? null;
    if (position === null) return info;
    // deno-coverage-ignore-stop
    if (parseLsn(position) >= this.applied) return info;
    this.applied = null;
    return { ...info, resumed: false };
  }

  /** The fork asks the engine's `watches` predicate per change
   * (`subscribe_tables`), so a table registered later is honored from its
   * next change on — nothing to send, nothing to wait for. */
  watch(): null {
    return null;
  }

  /** The fork's clock (v3.8.14's `quietMs`): data and keepalives reset it,
   * and the fork's watchdog asks for a keepalive every third of
   * `subscribe_timeout`, so a healthy idle stream stays under ~10 s. */
  quietMs(): number | null {
    return this.handle?.quietMs ?? null;
  }

  stop(): void {
    this.stopped = true;
    this.handle?.unsubscribe();
    this.handle = undefined;
  }
}
