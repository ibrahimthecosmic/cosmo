# The relay: Reconnects, resume and reset

Part of [The relay](README.md).

## Reconnects, resume and reset

The relay keeps a bounded buffer of recent transactions (`replayBytes`). When a
client reconnects it says where it was, and the relay either **replays** what it
missed — the app sees ordinary invalidation, exactly as a durable slot gives a
direct client — or tells it history is gone, and the app marks every
subscription stale once. In plain terms:

- **A network blip, or the relay closing a slow connection**: resumed from the
  buffer. The client watches its tables through `$metrics().live.relay.resumed`
  going up.
- **An orderly relay restart (`SIGTERM`, then start again) on the durable
  slot**: resumed. The apps reconnect within a second; the relay decodes and
  buffers everything for its first two seconds so what the slot retained while
  it was down is there to replay.
- **A relay crash during a write burst, or an app away long enough for the
  buffer to have evicted its position**: reset once — every subscription of that
  app refreshes.
- **The relay's own slot recreated** (Postgres invalidated it, or the relay runs
  on `--temporary` and its stream dropped): a `reset` to every app, counted in
  `$metrics().live.relay.resets`.
- **The relay's slot resumed behind what it decoded** (the database restored
  from a disk snapshot, a lagging standby promoted): `reset`, reason
  `history rewound` — resuming there would freeze every live query. So is an app
  reconnecting with a position **ahead** of a restarted relay's stream: the
  relay cannot tell a rewound database from one whose last acknowledgement was
  lost in the restart, and resets either way.

A quiet app is not left behind: when transactions it does not watch move the
stream, the relay sends it a position every few seconds, so a reconnect after an
idle hour still resumes.

**A link that stops delivering without closing** — a partition, a NAT or a
firewall dropping its state — is noticed from both ends. The relay writes to
every connection at least every 5 s (a position when there is nothing else), so
a client that hears nothing for 15 s drops the connection, reports one outage
and reconnects. The relay pings each app every 30 s and drops one that stopped
answering, freeing what it held.
