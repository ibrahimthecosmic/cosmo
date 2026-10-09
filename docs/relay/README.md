# The relay

Every cosmo client that runs a live query holds its own replication slot: the
server decodes the whole WAL once per app instance, every instance receives
every change of every published table, and every app role needs `REPLICATION`.
Ten instances are ten decoders. A serverless function cannot hold a replication
connection at all.

`cosmo relay` is one process per database that owns one durable slot, decodes
the stream once, and fans each committed transaction out over WebSocket to the
app instances that watch a table it touched. A client in relay mode holds no
slot, needs no `REPLICATION` privilege, and keeps every live-query guarantee it
has today. This guide covers when to run one, how, and what changes for the app;
the contract is [`specs/relay.md`](../../specs/relay.md).

## In this guide

- [Running the relay](running.md) — also: When to run one · Pointing a client at
  it
- [Letting the relay do the matching](matching.md) — also: What changes for the
  app
- [Reconnects, resume and reset](resume.md)
- [Running a set (failover)](failover.md)
- [Health and metrics](health.md) — also: What you take on
