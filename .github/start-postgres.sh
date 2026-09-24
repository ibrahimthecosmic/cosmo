#!/usr/bin/env bash
# Starts the e2e suite's Postgres: a `postgis/postgis:<tag>` container named
# cosmo-postgis on port 5432, with wal_level=logical (live queries) and pgvector
# (the extensible-scalars fixture, specs/extensible-scalars.md; the image
# carries citext/ltree already). A plain `docker run` rather than a service
# container because services cannot pass command-line flags.
#
#   .github/start-postgres.sh 18-3.6
#
# PG_NAME / PG_PORT override the container name and host port, for running the
# script beside a local cosmo-postgis.
set -euo pipefail

tag="$1"
major="${tag%%-*}"
name="${PG_NAME:-cosmo-postgis}"
port="${PG_PORT:-5432}"

docker run -d --name "$name" \
  -e POSTGRES_PASSWORD=postgres \
  -p "$port:5432" \
  "postgis/postgis:$tag" \
  -c wal_level=logical >/dev/null

wait_ready() {
  for i in $(seq 1 60); do
    if docker exec "$name" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then
      echo "postgres $major ready after ${i}s"
      return 0
    fi
    sleep 1
  done
  echo "postgres did not become ready"
  docker logs "$name"
  exit 1
}
wait_ready

# pgvector from the PGDG repo the image is built from (pgdg.list is already
# present). The 13-17 images are Debian bullseye, whose security repo stopped
# being signed when its LTS ended (2026-08-31): `apt-get update` fails on the
# expired Release file, so that source is dropped first. The main repo stays —
# the install upgrades the server package from it. 18 is trixie and needs none
# of it. The install also refreshes the server's contrib libraries, which the
# running (older) postmaster cannot load — restart so binaries match.
docker exec -e DEBIAN_FRONTEND=noninteractive "$name" bash -c "
  set -e
  . /etc/os-release
  if [ \"\$VERSION_CODENAME\" = bullseye ]; then
    sed -i '/bullseye-security/d' /etc/apt/sources.list
  fi
  apt-get update -qq
  apt-get install -y -qq postgresql-$major-pgvector >/dev/null
"
docker restart "$name" >/dev/null
wait_ready
docker exec "$name" psql -U postgres -tAc 'show server_version'
