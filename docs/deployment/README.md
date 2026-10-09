# Deploying against a real server

Every other guide assumes a database with Postgres's default settings, reached
directly by one process. Production sizes its pools, and often differs in three
more ways: a pooler sits in front, the database or the app's role carries
non-default settings, and the app connects as a least-privileged role. This
guide covers what cosmo needs from each, and what it does for you.

## In this guide

- [Behind a pooler](poolers.md) — also: Sizing the pool · Live queries on the
  server
- [Taking request JSON](request-json.md) — also: Moving to a new Postgres major
  · Two apps, one database
- [Server settings](server-settings.md) — also: Search paths · A
  least-privileged role
