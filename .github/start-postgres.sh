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
# Under GitHub Actions each job gets its own container name and a port Docker
# picks (PG_PORT=0) — needed while CI shared a persistent machine with a
# Postgres of its own on 5432 (until B428), and harmless on a hosted runner, or
# on any runner of your own. The script hands PG_NAME, PG_PORT and
# COSMO_TEST_ADMIN_URL to the later steps through $GITHUB_ENV; the job removes
# the container in an `if: always()` step. A job that dies before that step
# leaves its container behind, so the script first removes any CI container
# older than three hours.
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
        docker rm -f -v "$old" >/dev/null
      fi
    done
else
  name="${PG_NAME:-cosmo-postgis}"
  port="${PG_PORT:-5432}"
  labels=()
fi

# The image: postgis/postgis:<tag> plus pgvector from the PGDG repo the image is
# built from (pgdg.list is already present). The 13-17 images are Debian
# bullseye, whose security repo stopped being signed when its LTS ended
# (2026-08-31): `apt-get update` fails on the expired Release file, so that
# source is dropped first. The main repo stays — the install upgrades the server
# package from it. PGDG then moved bullseye off apt.postgresql.org (404 by
# 2026-10-05) to its archive host, so the pgdg source is pointed there. 18 is
# trixie and needs none of it.
#
# Built once and kept, rather than installed into every container: on a machine
# that keeps its images (a local one, a runner of your own) that saves each run
# the apt round trip and a server restart.
# It is rebuilt when this recipe changes (the label holds its hash) and once it
# is a week old, pulling the base again so a new minor release arrives.
image="cosmo-postgres:$tag"
recipe="FROM postgis/postgis:$tag
RUN set -e; . /etc/os-release; \\
  if [ \"\$VERSION_CODENAME\" = bullseye ]; then \\
    sed -i '/bullseye-security/d' /etc/apt/sources.list; \\
    sed -i 's|apt.postgresql.org|apt-archive.postgresql.org|' \\
      /etc/apt/sources.list.d/pgdg.list; \\
  fi; \\
  apt-get update -qq; \\
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-$major-pgvector >/dev/null; \\
  rm -rf /var/lib/apt/lists/*"
hash="$(printf '%s' "$recipe" | sha256sum | cut -c1-16)"
built="$(docker image inspect -f '{{index .Config.Labels "cosmo.recipe"}} {{.Created}}' "$image" 2>/dev/null || true)"
if [ "${built%% *}" != "$hash" ] ||
  [ "$(date -d "${built#* }" +%s)" -lt "$(($(date +%s) - 7 * 86400))" ]; then
  echo "building $image"
  printf '%s\n' "$recipe" |
    docker build --pull -q --label "cosmo.recipe=$hash" -t "$image" - >/dev/null
  # The image this one replaced, now untagged.
  docker image prune -f --filter label=cosmo.recipe >/dev/null
fi

if [ "$port" = 0 ]; then
  publish="127.0.0.1::5432"
else
  publish="127.0.0.1:$port:5432"
fi

docker run -d --name "$name" "${labels[@]}" \
  -e POSTGRES_PASSWORD=postgres \
  -p "$publish" \
  "$image" \
  -c wal_level=logical >/dev/null

if [ -n "${GITHUB_ENV:-}" ]; then
  echo "PG_NAME=$name" >>"$GITHUB_ENV"
fi

for i in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then
    echo "postgres $major ready after ${i}s"
    break
  fi
  if [ "$i" = 60 ]; then
    echo "postgres did not become ready"
    docker logs "$name"
    exit 1
  fi
  sleep 1
done
docker exec "$name" psql -U postgres -tAc 'show server_version'

port="$(docker port "$name" 5432/tcp | head -1)"
port="${port##*:}"
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "PG_PORT=$port"
    echo "COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:$port/postgres"
  } >>"$GITHUB_ENV"
fi
echo "$name on 127.0.0.1:$port"
