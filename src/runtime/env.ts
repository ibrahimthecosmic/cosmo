// Runtime adapters — the only place allowed to touch Node- or Deno-specific
// APIs. Everything else in src/ must be runtime-agnostic.
//
// Coverage-ignore policy: the coverage gate runs under Deno, so the Node
// (`process`) fallbacks below can never execute under it. They are exercised
// by the same suite on Node (`pnpm test`, no coverage) and by the tsc build,
// and each ignored range names that reason
// (plans/history/implementation-plan.md "Testing & coverage").

type Signal = 'SIGINT' | 'SIGTERM';

type EnvHost = {
  Deno?: {
    env: { get(name: string): string | undefined };
    args: string[];
    cwd(): string;
    exit(code: number): never;
    addSignalListener(signal: Signal, handler: () => void): void;
    removeSignalListener(signal: Signal, handler: () => void): void;
  };
  process?: {
    env: Record<string, string | undefined>;
    argv: string[];
    cwd(): string;
    exit(code: number): never;
    on(signal: Signal, handler: () => void): unknown;
    off(signal: Signal, handler: () => void): unknown;
  };
};

const host = globalThis as EnvHost;

export function getEnv(name: string): string | undefined {
  // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
  if (!host.Deno) return host.process?.env[name];
  // deno-coverage-ignore-stop
  return host.Deno.env.get(name);
}

/** CLI arguments after the script name, on either runtime. */
export function getArgs(): string[] {
  // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
  if (!host.Deno) return host.process?.argv.slice(2) ?? [];
  // deno-coverage-ignore-stop
  return host.Deno.args;
}

export function getCwd(): string {
  // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
  if (!host.Deno) return host.process?.cwd() ?? '/';
  // deno-coverage-ignore-stop
  return host.Deno.cwd();
}

/** Whether `meta` is the process entry module — `import.meta.main` on both
 * runtimes (Deno always; Node ≥22.11, and the package requires ≥26). Typed
 * via a cast because the DOM-flavored `ImportMeta` tsc builds against does
 * not declare `main`. */
export function isMain(meta: ImportMeta): boolean {
  return (meta as ImportMeta & { main?: boolean }).main === true;
}

export type { Signal };

/** Calls `handler` with every SIGINT and SIGTERM until the returned function
 * uninstalls it. While installed, a signal no longer ends the process: the
 * handler decides what happens. */
export function watchSignals(handler: (signal: Signal) => void): () => void {
  const signals: Signal[] = ['SIGINT', 'SIGTERM'];
  const handlers = new Map<Signal, () => void>();
  for (const signal of signals) {
    const listener = () => handler(signal);
    handlers.set(signal, listener);
    // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
    if (!host.Deno) host.process?.on(signal, listener);
    // deno-coverage-ignore-stop
    else host.Deno.addSignalListener(signal, listener);
  }
  return () => {
    for (const [name, listener] of handlers) {
      // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
      if (!host.Deno) host.process?.off(name, listener);
      // deno-coverage-ignore-stop
      else host.Deno.removeSignalListener(name, listener);
    }
  };
}

/** Resolves with the first SIGINT or SIGTERM — a long-running command's
 * cue to shut down in order instead of dying mid-write. */
export function onTerminate(): Promise<Signal> {
  return new Promise((resolve) => {
    const stop = watchSignals((signal) => {
      stop();
      resolve(signal);
    });
  });
}

export function exit(code: number): never {
  // deno-coverage-ignore-start -- Node-only path (and the unreachable guard
  // for a host with neither runtime global); the coverage gate runs under Deno
  if (!host.Deno) {
    host.process?.exit(code);
    throw new Error(`exit(${code}) unsupported on this runtime`);
  }
  // deno-coverage-ignore-stop
  return host.Deno.exit(code);
}
