#!/usr/bin/env bash
# Starts the e2e suite's Postgres: a `postgis/postgis:<tag>` container with
# wal_level=logical (live queries) and pgvector (the extensible-scalars fixture,
# specs/extensible-scalars.md; the image carries citext/ltree already). A plain
# `docker run` rather than a service container because services cannot pass
# command-line flags.
#
#   .github/start-postgres.sh 18-3.6
#
# Locally it is a container named cosmo-postgis on 127.0.0.1:5432; PG_NAME /
# PG_PORT override both, for running the script beside a local cosmo-postgis.
#
# Under GitHub Actions the jobs run on a persistent self-hosted machine that has
# its own Postgres on 5432 and may run jobs side by side, so each job gets its
# own container name and a port Docker picks (PG_PORT=0). The script hands
# PG_NAME, PG_PORT and COSMO_TEST_ADMIN_URL to the later steps through
# $GITHUB_ENV; the job removes the container in an `if: always()` step. A job
# that dies before that step leaves its container behind, so the script first
# removes any CI container older than three hours.
#
# The port is published on the loopback interface only: the image's
# postgres/postgres superuser must never be reachable from outside the host.
set -euo pipefail

tag="$1"
major="${tag%%-*}"
if [ "${GITHUB_ACTIONS:-}" = true ]; then
  name="${PG_NAME:-cosmo-ci-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$GITHUB_JOB-$major}"
  port="${PG_PORT:-0}"
  labels=(--label cosmo-ci --label "cosmo-ci.started=$(date +%s)")
  cutoff=$(($(date +%s) - 3 * 3600))
  docker ps -a --filter label=cosmo-ci \
    --format '{{.Names}} {{.Label "cosmo-ci.started"}}' |
    while read -r old started; do
      if [ "${started:-0}" -lt "$cutoff" ]; then
        echo "removing stale CI container $old"
        docker rm -f "$old" >/dev/null
      fi
    done
else
  name="${PG_NAME:-cosmo-postgis}"
  port="${PG_PORT:-5432}"
  labels=()
fi

if [ "$port" = 0 ]; then
  publish="127.0.0.1::5432"
else
  publish="127.0.0.1:$port:5432"
fi

docker run -d --name "$name" "${labels[@]}" \
  -e POSTGRES_PASSWORD=postgres \
  -p "$publish" \
  "postgis/postgis:$tag" \
  -c wal_level=logical >/dev/null

if [ -n "${GITHUB_ENV:-}" ]; then
  echo "PG_NAME=$name" >>"$GITHUB_ENV"
fi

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

# Read after the restart: a port Docker picked can change across one.
port="$(docker port "$name" 5432/tcp | head -1)"
port="${port##*:}"
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "PG_PORT=$port"
    echo "COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:$port/postgres"
  } >>"$GITHUB_ENV"
fi
echo "$name on 127.0.0.1:$port"
