// `cosmo migrate`'s wait between attempts of a file that tripped
// lock_timeout (B236): doubling from ~0.5 s, jittered into the upper half,
// so two deploys behind one lock do not retry in step.
import { test } from '../runtime.ts';
import { assert } from './util.ts';
import { LOCK_ATTEMPTS, lockBackoff } from '../../src/cli/migrate/mod.ts';

test('migrate: the lock backoff doubles, jittered (B236)', () => {
  for (let attempt = 1; attempt < LOCK_ATTEMPTS; attempt++) {
    const full = 500 * 2 ** (attempt - 1);
    for (let i = 0; i < 50; i++) {
      const wait = lockBackoff(attempt);
      assert(
        wait >= full / 2 && wait <= full,
        `attempt ${attempt}: ${wait} ms outside [${full / 2}, ${full}]`,
      );
    }
  }
});
