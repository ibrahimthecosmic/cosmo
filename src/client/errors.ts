// The client's error type. Every failure the runtime raises deliberately —
// metadata validation, unsupported surfaces, misuse the type layer cannot
// catch — is a CosmoError; driver errors pass through untouched.
export class CosmoError extends Error {
  override name = 'CosmoError';
}
