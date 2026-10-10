# Live queries

`subscribe: true` turns any read into a **live query**: the query runs once,
answers, and then re-runs whenever a committed transaction could have changed
its result, emitting the full result each time. Nothing is patched or diffed
client-side; the database re-answers the question, and cosmo only decides
_which_ queries to re-ask and _when_.

A live query re-runs on a write to any table the read touches — its own, every
included relation's, the rows behind a `_count` or an aggregate — and only when
that write could move the result: [what triggers a refresh](refreshes.md).

This guide is the practical side. The contract is
[`specs/subscriptions.md`](../../specs/subscriptions.md); the snippets run
against the schema in [`examples/blog/`](../../examples/blog) and are
type-checked by `deno task check:docs`.

## In this guide

- [Prerequisites](prerequisites.md) — also: Opening a live query · The events
- [What moved: the delta event](delta.md) — also: Controlling a subscription ·
  Naming the payload type
- [What triggers a refresh](refreshes.md) — also: Throttling
- [Errors and reconnects](errors.md) — also: Keyed refreshes
- [Limitations worth knowing](limitations.md) — also: Shutting down
