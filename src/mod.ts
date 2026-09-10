// cosmo — type-first, Postgres-native ORM for TypeScript (Node.js + Deno).
// Public entry point: the full type layer plus the client factory.
export type * from './types/mod.ts';
export {
  CheckViolationError,
  ConcurrencyError,
  CosmoError,
  createClient,
  createValidators,
  customFrom,
  DatabaseError,
  DataError,
  defineCustom,
  ExclusionViolationError,
  ForeignKeyError,
  LockTimeoutError,
  NotFoundError,
  NotNullViolationError,
  QueryCancelledError,
  UniqueViolationError,
  ValidationError,
  VersionConflictError,
} from './client/mod.ts';
export type { ClientOptions } from './client/mod.ts';
