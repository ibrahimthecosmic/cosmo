// `cosmo/migrate` — the migration runner as functions (specs/migrations.md
// "Programmatic API"). A separate entry from `cosmo` so an application that
// only queries never loads the file reader and splitter.
export {
  type AppliedMigration,
  type LedgerEntry,
  migrate,
  type MigrateOptions,
  type MigrateResult,
  MigrationError,
  type MigrationOptions,
  type MigrationStatus,
  migrationStatus,
  subscriptionSetup,
  type SubscriptionSetupOptions,
} from './cli/migrate/api.ts';
