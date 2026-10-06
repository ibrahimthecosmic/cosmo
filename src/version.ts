// The package's version, as code: the metadata artifact records which cosmo
// wrote it (specs/metadata.md "Format version", B226), the runtime names
// itself in a skew message, and `cosmo --version` prints it. A constant, not
// a read of package.json — the client runs where there is no file system
// (workerd). tests/unit/version_test.ts holds it equal to
// package.json#version; the release ritual bumps both.
export const VERSION = '0.16.0';
