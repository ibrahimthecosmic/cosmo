// Runs one guide's probe for `check:docs --run` (B277): imports it, and
// prints one `__docs_run__` line — `ok`, or the guide line of the last
// statement that started (the probe sets `__docLine` before each) and the
// error. A top-level `await` that rejects rejects the import; anything that
// throws outside it, and a guide that never finishes, are caught here too.
// It exits when the guide's body is done: clients the guide left open, live
// queries included, end with the process.
import process from 'node:process';

const [probe, timeout] = process.argv.slice(2);
const at = globalThis as { __docLine?: number };

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return `${error.name}: ${error.message}`.split('\n')[0];
}

function fail(how: string, error: unknown): never {
  // `DOCS_RUN_STACK=1` prints where it threw, for chasing one down.
  if (process.env.DOCS_RUN_STACK === '1') console.error(error);
  console.log(`__docs_run__ ${at.__docLine ?? 0} ${how} ${describe(error)}`);
  process.exit(1);
}

globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  fail('unhandled', event.reason);
});
globalThis.addEventListener('error', (event) => {
  event.preventDefault();
  fail('uncaught', event.error);
});
setTimeout(
  () => fail('timeout', new Error(`not done within ${timeout} ms`)),
  Number(timeout),
);
try {
  await import(probe);
} catch (error) {
  fail('threw', error);
}
console.log('__docs_run__ ok');
process.exit(0);
