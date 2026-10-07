// The client's own warnings (B269): a read cache that switched itself off,
// a replica identity that drifted from the artifact, a membership cap, a
// live error nobody listens to, `$disconnect` waiting on a transaction, a
// relay declining the client's registrations. Each was a hard-wired
// `console.warn` / `console.error` that named no client — a process with two
// read "publication "cosmo" does not exist", and could not say which
// database. They go through one function now: prefixed with the client's
// `name`, routed to `onWarning` when one is given.

/** Which warning, as a stable name a logger can switch on. */
export type CosmoWarningCode =
  /** The read cache switched itself off (specs/read-cache.md). */
  | 'read-cache-disabled'
  /** A table's replica identity no longer matches the artifact. */
  | 'replica-identity-drift'
  /** An include hop spans more keys than `subscribe.membershipCap`. */
  | 'membership-cap'
  /** A live query failed with no `error` listener. */
  | 'unheard-live-error'
  /** `$disconnect` is waiting on manual transactions. */
  | 'open-transactions'
  /** The relay did not take this client's registrations. */
  | 'relay-matching-declined'
  /** A replica is out of recovery and is not the primary (B301). */
  | 'replica-diverged'
  /** A required translated column read null: its row has no translation
   * row (B339). */
  | 'missing-translation'
  /** A model table Postgres refuses UPDATE and DELETE on: its REPLICA
   * IDENTITY FULL holds a generated column the publication does not
   * publish (B345). */
  | 'unpublished-generated-columns';

/** One warning, as `onWarning` receives it. */
export interface CosmoWarning {
  code: CosmoWarningCode;
  /** The line the default prints: `cosmo: …`, or `cosmo [name]: …` on a
   * named client. */
  message: string;
  /** The client's `name`, when it has one. */
  client?: string;
  /** The error behind it, when there is one. */
  error?: Error;
}

/** Raise one warning: `text` is the line after the `cosmo:` prefix. */
export type Warn = (
  code: CosmoWarningCode,
  text: string,
  error?: Error,
) => void;

/** The prefix of every line a client prints: `cosmo` or `cosmo [name]`. */
export function prefixOf(name: string | undefined): string {
  return name === undefined ? 'cosmo' : `cosmo [${name}]`;
}

/** The two that report a failure rather than a degradation print as
 * errors, as they always did. */
const ERRORS: ReadonlySet<CosmoWarningCode> = new Set([
  'unheard-live-error',
  'open-transactions',
]);

/** The default `onWarning`: one line on stderr. */
export function printWarning(warning: CosmoWarning): void {
  if (ERRORS.has(warning.code)) console.error(warning.message);
  else console.warn(warning.message);
}

export function warner(
  name: string | undefined,
  onWarning: (warning: CosmoWarning) => void = printWarning,
): Warn {
  const prefix = prefixOf(name);
  return (code, text, error) => {
    const warning: CosmoWarning = { code, message: `${prefix}: ${text}` };
    if (name !== undefined) warning.client = name;
    if (error !== undefined) warning.error = error;
    onWarning(warning);
  };
}
