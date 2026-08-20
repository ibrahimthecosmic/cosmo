// The client's error type. Every failure the runtime raises deliberately —
// metadata validation, unsupported surfaces, misuse the type layer cannot
// catch — is a CosmoError; driver errors pass through untouched.
export class CosmoError extends Error {
  override name = 'CosmoError';
}

/** Surfaces that exist in the type layer but land in a later milestone
 * (specs/README.md roadmap). Throwing beats silently mis-executing. */
export function notImplemented(surface: string, milestone: string): never {
  throw new CosmoError(
    `cosmo: ${surface} is not implemented yet (lands in ${milestone})`,
  );
}
