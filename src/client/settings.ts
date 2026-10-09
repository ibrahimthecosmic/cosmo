// The session settings cosmo's readers depend on (B140). Every decoder —
// the driver's and cosmo's own (decode.ts#timestampText, naiveTimestamp, the
// range parser) — reads the text Postgres prints, and four server settings
// decide that text: `DateStyle` (ISO dates), `IntervalStyle` (the interval
// carrier is its text), `bytea_output` (hex) and `extra_float_digits`
// (shortest-exact floats). Each comes from the database's or the role's
// defaults, so a legacy `ALTER DATABASE … SET` corrupted reads with no error.
//
// Pools cosmo opens pin the first two as startup parameters — as does the
// replication connection the driver derives from the same options. The other
// two are never pinned: a transaction-mode pooler refuses a startup
// parameter it does not track (PgBouncer tracks the first two), so pinning
// them would break every pooled deployment. `$verify()` reports them instead
// (verify.ts#readSettings).
import type { Sql } from 'postgres';
import type { SchemaDifference } from '../types/client.ts';
import { CosmoError } from './errors.ts';

/** Startup parameters for every pool cosmo opens from a URL. */
export const STARTUP_PARAMETERS: Readonly<Record<string, string>> = {
  DateStyle: 'ISO, MDY',
  IntervalStyle: 'postgres',
};

/** The reported settings a pool cosmo did not open may carry wrongly, with
 * the test each must pass. The server reports both in `ParameterStatus`
 * (on connect and on every `SET`), which the driver keeps in
 * `sql.parameters`. */
const REPORTED: readonly { name: string; ok: (value: string) => boolean }[] = [
  { name: 'DateStyle', ok: (value) => /^ISO\b/i.test(value) },
  { name: 'IntervalStyle', ok: (value) => value === 'postgres' },
];

/** The check every statement runs, before dispatch and on its result
 * (execute.ts): a pool whose server reported a non-ISO `DateStyle` or a
 * non-`postgres` `IntervalStyle` is refused, from its first statement on.
 * A pool cosmo opened carries both as startup parameters and never trips it,
 * unless its URL overrides them. Nothing is known before the first connect,
 * so that statement's result is what the check refuses. */
export function settingsCheck(instances: readonly Sql[]): () => void {
  return () => {
    for (const sql of instances) {
      const parameters = (sql as { parameters?: Record<string, string> })
        .parameters;
      if (parameters === undefined) continue;
      for (const { name, ok } of REPORTED) {
        const value = parameters[name];
        if (value === undefined || ok(value)) continue;
        throw new CosmoError({
          reason: 'server-setup',
          message:
            `cosmo: the server's ${name} is "${value}", and cosmo reads ${
              name === 'DateStyle'
                ? 'ISO dates'
                : "intervals in the 'postgres' style"
            } — open the postgres() instance with \`connection: { DateStyle: 'ISO, MDY', IntervalStyle: 'postgres' }\`, or pass cosmo the URL and it pins both (docs/deployment/poolers.md)`,
        });
      }
    }
  };
}

/** The two unreported settings, as `$verify()` reads them. */
export interface OutputSettings {
  bytea: string;
  digits: number;
}

/** `$verify()`'s settings half: a non-`hex` `bytea_output` reads `0xdeadbeef`
 * as one byte and writes a read row back empty; `extra_float_digits < 1`
 * rounds every float that reaches cosmo as text. */
export function settingsDifferences(
  settings: OutputSettings,
): SchemaDifference[] {
  const differences: SchemaDifference[] = [];
  const setting = (name: string, expected: string, actual: string) => ({
    kind: 'setting' as const,
    model: '',
    relation: '',
    column: name,
    expected,
    actual,
    message:
      `the server's ${name} is ${actual}, and cosmo reads ${expected} — set it for the app's database or role (\`ALTER DATABASE … SET ${name} = ${
        name === 'bytea_output' ? "'hex'" : '3'
      }\`, or \`ALTER ROLE\`); a pooler rejects it as a startup parameter (docs/deployment/server-settings.md)`,
  });
  if (settings.bytea !== 'hex') {
    differences.push(setting('bytea_output', 'hex', settings.bytea));
  }
  if (settings.digits < 1) {
    differences.push(
      setting('extra_float_digits', 'at least 1', String(settings.digits)),
    );
  }
  return differences;
}
