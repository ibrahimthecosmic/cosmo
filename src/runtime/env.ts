// Runtime adapters — the only place allowed to touch Node- or Deno-specific
// APIs. Everything else in src/ must be runtime-agnostic.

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
  if (host.Deno) return host.Deno.env.get(name);
  return host.process?.env[name];
}

/** CLI arguments after the script name, on either runtime. */
export function getArgs(): string[] {
  if (host.Deno) return host.Deno.args;
  return host.process?.argv.slice(2) ?? [];
}

export function getCwd(): string {
  if (host.Deno) return host.Deno.cwd();
  return host.process?.cwd() ?? '/';
}

/** Whether `meta` is the process entry module — `import.meta.main` on both
 * runtimes (Deno always; Node ≥22.11, and the package requires ≥26). Typed
 * via a cast because the DOM-flavored `ImportMeta` tsc builds against does
 * not declare `main`. */
export function isMain(meta: ImportMeta): boolean {
  return (meta as ImportMeta & { main?: boolean }).main === true;
}

export function exit(code: number): never {
  (host.Deno ?? host.process)?.exit(code);
  throw new Error(`exit(${code}) unsupported on this runtime`);
}

export function isDeno(): boolean {
  return (globalThis as EnvHost).Deno !== undefined;
}
