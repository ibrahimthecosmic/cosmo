# Observability

Three read-only windows into what a client does: a per-statement **query hook**,
**`toSQL()`** on every lazy query, and a **`$metrics()`** snapshot. None of them
can change a query. The contract is
[`specs/observability.md`](../../specs/observability.md); the snippets run
against [`examples/blog/`](../../examples/blog).

## In this guide

- [The query hook](query-hook.md) — also: Tracing a statement to its code
- [Client warnings](warnings.md) — also: Request context, traces and stacks ·
  Server notices · toSQL()
- [$metrics()](metrics.md)
