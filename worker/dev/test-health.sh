#!/usr/bin/env bash
# The health check's integration suite (test/healthDatabase.test.ts) on real servers, one per major
# version of PostgreSQL. Each one is a container of its own, started with a generated password and
# removed at the end, whatever the result.
#
#   dev/test-health.sh                # 13 14 15 16 17, one after another
#   dev/test-health.sh 16             # one
#   HEALTH_TEST_PORT=15400 dev/test-health.sh 16   # 127.0.0.1:15416 (default 55460 + version)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
base="${HEALTH_TEST_PORT:-55460}"
prefix="${HEALTH_TEST_NAME:-db-health-test}"
[ "$#" -gt 0 ] || set -- 13 14 15 16 17

container=""
remove() { [ -z "$container" ] || docker rm -f -v "$container" >/dev/null; container=""; }
trap remove EXIT

for version in "$@"; do
  case "$version" in 1[3-9]) ;; *) echo "not a major version this script knows: $version" >&2; exit 2 ;; esac
  password="$(openssl rand -hex 16)"
  port="$((base + version))"
  # Few connections, so the suite can take them all; prepared transactions are off by default.
  # The value travels in the environment, not on the command line.
  container="$(POSTGRES_PASSWORD="$password" docker run -d --name "$prefix-$version-$$" -e POSTGRES_PASSWORD -p "127.0.0.1:${port}:5432" "postgres:${version}-alpine" -c max_connections=30 -c max_prepared_transactions=5)"
  ready=""
  # Over TCP: the image's first start listens on its socket only while it initializes.
  for _ in $(seq 1 60); do
    if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; then ready=1; break; fi
    sleep 1
  done
  [ -n "$ready" ] || { echo "postgres:$version did not become ready" >&2; exit 1; }
  echo "── PostgreSQL $version"
  (cd "$here/.." && SQL_BROWSER_TEST_HEALTH_DATABASE_URL="postgresql://postgres:${password}@127.0.0.1:${port}/postgres" bun test test/healthDatabase.test.ts)
  remove
done
