// The async context a `$transaction` callback runs in (B213): Node's
// `AsyncLocalStorage`, which Node, Deno, Bun and workerd under
// `nodejs_compat` all provide. It is reached through
// `process.getBuiltinModule`, not an import: the client must load where
// there is no `node:` module at all (workerd without the flag, which the
// Workers smoke test bundles), and there the context is simply absent.

/** The members of an `AsyncLocalStorage` cosmo uses. */
export interface AsyncContext<T> {
  run<R>(store: T, fn: () => R): R;
  exit<R>(fn: () => R): R;
  getStore(): T | undefined;
}

type Host = {
  process?: { getBuiltinModule?: (id: string) => unknown };
};

/** A fresh async context, or undefined where the runtime has none. */
export function asyncContext<T>(
  host: Host = globalThis as Host,
): AsyncContext<T> | undefined {
  const hooks = host.process?.getBuiltinModule?.('node:async_hooks') as
    | { AsyncLocalStorage?: new () => AsyncContext<T> }
    | undefined;
  const Storage = hooks?.AsyncLocalStorage;
  return Storage === undefined ? undefined : new Storage();
}
