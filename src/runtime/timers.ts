// The clocks and timers cosmo schedules with, taken once at module load
// (backlog B300, B305). A test runner's fake timers (`vi.useFakeTimers()`,
// Jest's, `@sinonjs/fake-timers`, Deno's `FakeTime`) swap the globals after
// cosmo is imported; through these copies a database call, a live refresh
// window and a timeout keep real time while the test's own code sees the
// fake clock. Web-standard on every runtime cosmo runs on, so nothing here
// is runtime-specific — it lives beside the adapters as the one place the
// globals are read.

type Handle = ReturnType<typeof globalThis.setTimeout>;

const host = globalThis;
const realSetTimeout = host.setTimeout;
const realClearTimeout = host.clearTimeout;
const realSetInterval = host.setInterval;
const realClearInterval = host.clearInterval;
const realQueueMicrotask = host.queueMicrotask;
const realDateNow = Date.now;
const realPerformance = host.performance;
const realPerformanceNow = realPerformance.now;

export function setTimeout(fn: () => void, ms?: number): Handle {
  return realSetTimeout(fn, ms);
}

export function clearTimeout(handle: Handle | undefined): void {
  realClearTimeout(handle);
}

export function setInterval(fn: () => void, ms?: number): Handle {
  return realSetInterval(fn, ms);
}

export function clearInterval(handle: Handle | undefined): void {
  realClearInterval(handle);
}

export function queueMicrotask(fn: () => void): void {
  realQueueMicrotask(fn);
}

/** Wall-clock milliseconds since the epoch, for comparing with a time
 * another clock wrote (a commit timestamp). Never a duration: a step of the
 * host clock (NTP, a VM resume) moves it (B305). */
export function wallNow(): number {
  return realDateNow();
}

/** Monotonic milliseconds, for every duration and deadline (B305): an
 * arbitrary origin, never stepped. It may stop while the host is suspended,
 * which the read cache covers by checking the wall clock too. */
export function monotonicNow(): number {
  return realPerformanceNow.call(realPerformance);
}
