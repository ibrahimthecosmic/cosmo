#!/usr/bin/env bash
# Starts a streaming standby of the e2e Postgres (backlog B299): a container
# from the same image, filled by pg_basebackup from the primary that
# .github/start-postgres.sh started, kept in hot standby. The read-replica e2e
# (tests/integration/standby_test.ts) runs against it; without it those steps
# skip. A real standby is what found B299 (a live barrier one record early),
# B301 (a promoted standby kept serving reads) and B304 (recovery conflicts):
# a primary listed as its own replica could find none of them.
#
#   PG_NAME=cosmo-postgis STANDBY_PORT=5436 .github/start-standby.sh 18-3.6
#
# PG_NAME names the primary's container (start-postgres.sh exports it under
# GitHub Actions). The standby is `$PG_NAME-standby` on a loopback port
# (STANDBY_PORT; 0, the CI default, takes a free one), on a network shared
# with the primary so the base backup can reach it by name. Re-running
# replaces the standby with a fresh copy — the e2e does that itself after it
# promotes one (B301), through COSMO_TEST_STANDBY_REBUILD.
#
# The standby cancels a conflicting read after 1 s (max_standby_streaming_delay)
# rather than the default 30, so the recovery-conflict step stays short.
#
# Exported through $GITHUB_ENV (and printed): COSMO_TEST_STANDBY_URL,
# COSMO_TEST_STANDBY_CONTAINER, COSMO_TEST_STANDBY_REBUILD.
set -euo pipefail

tag="$1"
primary="${PG_NAME:?PG_NAME names the primary container}"
name="${STANDBY_NAME:-$primary-standby}"
network="${STANDBY_NETWORK:-$primary-net}"
if [ "${GITHUB_ACTIONS:-}" = true ]; then
  port="${STANDBY_PORT:-0}"
  labels=(--label cosmo-ci --label "cosmo-ci.started=$(date +%s)")
else
  port="${STANDBY_PORT:-5436}"
  labels=()
fi
image="cosmo-postgres:$tag"

docker rm -f -v "$name" >/dev/null 2>&1 || true
docker network create "$network" >/dev/null 2>&1 || true
docker network connect "$network" "$primary" >/dev/null 2>&1 || true

# Replication connections from the network. The image's pg_hba.conf matches
# `all` databases, which does not cover `replication`. The line takes the
# image's own method: Postgres 13 stores the password as md5, which a
# scram-sha-256 line refuses.
docker exec "$primary" bash -c '
  hba=$(psql -U postgres -Atc "show hba_file")
  method=$(awk "\$1 == \"host\" && \$2 == \"all\" && \$3 == \"all\" && \$4 == \"all\" { print \$NF; exit }" "$hba")
  grep -q "^host replication all all " "$hba" ||
    echo "host replication all all ${method:-scram-sha-256}" >>"$hba"
  psql -U postgres -Atc "select pg_reload_conf()" >/dev/null'

# A port of Docker's choosing changes on `docker restart`, and the e2e
# restarts the standby to freeze replay at a recovery target: take a free
# port now and publish it fixed.
if [ "$port" = 0 ]; then
  port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
fi
publish="127.0.0.1:$port:5432"

# The data directory lives in the image's volume, so it survives the restart
# the e2e performs to freeze replay at a recovery target.
entry='set -e
D=/var/lib/postgresql/standby
if [ ! -s "$D/PG_VERSION" ]; then
  mkdir -p "$D" && chown -R postgres:postgres /var/lib/postgresql && chmod 700 "$D"
  gosu postgres pg_basebackup -h "$PRIMARY" -U postgres -D "$D" -R -X stream -c fast
fi
exec gosu postgres postgres -D "$D" -c hot_standby=on \
  -c max_standby_streaming_delay=1s -c listen_addresses="*"'

docker run -d --name "$name" "${labels[@]}" --network "$network" \
  -e PGPASSWORD=postgres -e PRIMARY="$primary" \
  -p "$publish" --entrypoint bash "$image" -c "$entry" >/dev/null

for i in $(seq 1 90); do
  if docker exec "$name" psql -U postgres -h 127.0.0.1 -Atc \
    'select pg_is_in_recovery()' 2>/dev/null | grep -q t; then
    echo "standby ready after ${i}s"
    break
  fi
  if [ "$i" = 90 ]; then
    echo "standby did not become ready"
    docker logs "$name"
    exit 1
  fi
  sleep 1
done

port="$(docker port "$name" 5432/tcp | head -1)"
port="${port##*:}"
url="postgres://postgres:postgres@127.0.0.1:$port/postgres"
rebuild="PG_NAME=$primary STANDBY_NAME=$name STANDBY_NETWORK=$network STANDBY_PORT=$port $0 $tag"
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "COSMO_TEST_STANDBY_URL=$url"
    echo "COSMO_TEST_STANDBY_CONTAINER=$name"
    echo "COSMO_TEST_STANDBY_REBUILD=$rebuild"
  } >>"$GITHUB_ENV"
fi
echo "$name on 127.0.0.1:$port (standby of $primary)"
echo "export COSMO_TEST_STANDBY_URL=$url COSMO_TEST_STANDBY_CONTAINER=$name"
echo "export COSMO_TEST_STANDBY_REBUILD='$rebuild'"
