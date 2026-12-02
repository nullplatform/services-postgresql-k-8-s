#!/usr/bin/env bash
# The POC's local database: starts the `np-query-poc-postgres` container when it is not there,
# applies dev/seed.sql and writes dev/.env (mode 600) with the two URLs the worker and its tests
# use. Passwords are generated here, kept only in dev/.env, and never printed.
#
#   dev/setup.sh                 # port 55440
#   SQL_BROWSER_DEV_PORT=55441 dev/setup.sh
set -euo pipefail

name=np-query-poc-postgres
port="${SQL_BROWSER_DEV_PORT:-55440}"
here="$(cd "$(dirname "$0")" && pwd)"
env_file="$here/.env"

password_of() { # the password of the URL a variable of dev/.env holds
  sed -n "s|^$1=postgresql://[^:]*:\([^@]*\)@.*|\1|p" "$env_file"
}

exists="$(docker ps -a --filter "name=^${name}$" --format '{{.Names}}')"
if [ -f "$env_file" ]; then
  admin_password="$(password_of SQL_BROWSER_TEST_ADMIN_DATABASE_URL)"
  ro_password="$(password_of SQL_BROWSER_DEV_DATABASE_URL)"
elif [ -n "$exists" ]; then
  echo "container $name exists but $env_file does not: its passwords are unknown. Remove the container (docker rm -f $name) and run this again." >&2
  exit 1
else
  admin_password="$(openssl rand -hex 16)"
  ro_password="$(openssl rand -hex 16)"
fi

if [ -z "$exists" ]; then
  # The value travels in the environment, not on the command line.
  POSTGRES_PASSWORD="$admin_password" docker run -d --name "$name" -e POSTGRES_PASSWORD -p "127.0.0.1:${port}:5432" postgres:16 >/dev/null
else
  docker start "$name" >/dev/null
  port="$(docker port "$name" 5432/tcp | sed -n 's/.*:\([0-9]*\)$/\1/p' | head -1)"
fi

# Over TCP: the image's first start listens on its socket only while it initializes.
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres; then ready=1; break; fi
  sleep 1
done
[ "${ready:-}" = 1 ] || { echo "$name did not become ready" >&2; exit 1; }

RO_PASSWORD="$ro_password" docker exec -i -e RO_PASSWORD "$name" psql -q -U postgres -f - < "$here/seed.sql" >/dev/null

umask 077
cat > "$env_file" <<EOF
# Written by dev/setup.sh: throwaway credentials of the local POC database. Never commit.
# The read-only role the dev resolver connects as.
SQL_BROWSER_DEV_DATABASE_URL=postgresql://browser_ro:${ro_password}@127.0.0.1:${port}/shop
# The superuser: only the tests use it, to prove the read-only transaction (not the role) stops a write.
SQL_BROWSER_TEST_ADMIN_DATABASE_URL=postgresql://postgres:${admin_password}@127.0.0.1:${port}/shop
EOF
chmod 600 "$env_file"
echo "ready: container $name, 127.0.0.1:${port}, database shop, role browser_ro; URLs in dev/.env"
