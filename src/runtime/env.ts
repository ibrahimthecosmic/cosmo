// Runtime adapters — the only place allowed to touch Node- or Deno-specific
// APIs. Everything else in src/ must be runtime-agnostic.
//
// Coverage-ignore policy: the coverage gate runs under Deno, so the Node
// (`process`) fallbacks below can never execute under it. They are exercised
// by the same suite on Node (`pnpm test`, no coverage) and by the tsc build,
// and each ignored range names that reason (plans/implementation-plan.md
// "Testing & coverage").

type EnvHost = {
  Deno?: {
    env: { get(name: string): string | undefined };
    args: string[];
    cwd(): string;
    exit(code: number): never;
  };
  process?: {
    env: Record<string, string | undefined>;
    argv: string[];
    cwd(): string;
    exit(code: number): never;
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
