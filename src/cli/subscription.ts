// `cosmo subscription-setup` (specs/cli.md): create the publication if
// missing and apply requested replica-identity changes. An explicit operator
// action — the runtime only verifies, lazily, at first `subscribe()`.
import postgres from 'postgres';

export interface SubscriptionSetupOptions {
  url: string;
  publication: string;
  /** Tables to `ALTER TABLE … REPLICA IDENTITY FULL`. */
  replicaIdentityFull: string[];
  log: (line: string) => void;
}

export async function subscriptionSetup(
  options: SubscriptionSetupOptions,
): Promise<void> {
  const sql = postgres(options.url, { prepare: false });
  try {
    const existing = await sql`
      SELECT 1 FROM pg_publication WHERE pubname = ${options.publication}
    `;
    if (existing.length === 0) {
      // FOR ALL TABLES — covers truncate by default (specs/cli.md).
      await sql`CREATE PUBLICATION ${sql(options.publication)} FOR ALL TABLES`;
      options.log(
        `cosmo subscription-setup: created publication "${options.publication}"`,
      );
    } else {
      options.log(
        `cosmo subscription-setup: publication "${options.publication}" exists`,
      );
    }
    for (const table of options.replicaIdentityFull) {
      await sql`ALTER TABLE ${sql(table)} REPLICA IDENTITY FULL`;
      options.log(
        `cosmo subscription-setup: ${table} → REPLICA IDENTITY FULL`,
      );
    }
  } finally {
    await sql.end();
  }
}
