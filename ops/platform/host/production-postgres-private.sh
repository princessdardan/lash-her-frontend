#!/bin/bash
# Run on the reviewed production instance. Preserve the existing cluster and WAL.
set -Eeuo pipefail
umask 077
[[ $# == 2 && "$1" == production/lash-her-api-production-host/postgres-private && "$(id -u)" == 0 ]]
[[ "$2" =~ ^[a-f0-9]{32}$ && "$(cat /etc/machine-id)" == "$2" ]]
root=/var/lib/lash-her/production-postgres
config=/etc/lash-her/production-postgres
here="$(cd -- "$(dirname -- "$0")" && pwd)"
mountpoint -q "$root"
[[ "$(findmnt -n -o SOURCE --mountpoint "$root")" != "$(findmnt -n -o SOURCE --mountpoint /)" ]]
test "$(cat "$root/data/18/docker/PG_VERSION")" = 18
exec 9>/run/lock/lash-her-release.lock
flock -n 9

cluster=lash-her-production-postgres
previous=lash-her-production-postgres-socket-only
network=lash-her-production-postgres
system_id=7711592703488815152
pg() { docker exec -u postgres "$cluster" psql -XAtq -v ON_ERROR_STOP=1 -d postgres -c "$1"; }
[[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$cluster")" == none ]]
[[ "$(pg 'select system_identifier from pg_control_system()')" == "$system_id" ]]
[[ "$(pg "select count(*) from pg_roles where rolcanlogin and rolname ~ '^lash_her_(frontend|course|community)_production_(runtime|migration)$'")" == 0 ]]
[[ "$(pg "select (current_setting('archive_mode') = 'on' and not pg_is_in_recovery())::int")" == 1 ]]
[[ -z "$(ss -H -ltn sport = :5432)" ]]
! docker container inspect "$previous" >/dev/null 2>&1
openssl verify -CAfile "$config/tls/ca.pem" -purpose sslserver \
  -verify_hostname postgres.production.lashher.internal "$config/tls/cert.pem" >/dev/null
[[ "$(stat -c %a "$config/tls/key.pem")" == 600 ]]
[[ "$(stat -c %u "$config/tls/key.pem")" == "$(docker exec "$cluster" id -u postgres)" ]]
cmp -s "$here/production-postgres.pg_hba.conf" "$config/pg_hba.conf"
cmp -s "$here/production-postgres.pg_ident.conf" "$config/pg_ident.conf"
install -d -o "$(docker exec "$cluster" id -u postgres)" -g "$(docker exec "$cluster" id -g postgres)" -m 0700 "$root/maintenance-socket"
test -x /usr/local/libexec/lash-her/production-postgres-archive-wal

if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --driver bridge --internal --subnet 172.29.60.0/24 "$network" >/dev/null
fi
[[ "$(docker network inspect -f '{{.Internal}}/{{.Driver}}/{{(index .IPAM.Config 0).Subnet}}/{{len .Containers}}' "$network")" == true/bridge/172.29.60.0/24/0 ]]

docker stop --time 40 "$cluster" >/dev/null
if ! docker rename "$cluster" "$previous"; then
  docker start "$cluster" >/dev/null
  exit 1
fi
rollback_container() {
  if docker container inspect "$cluster" >/dev/null 2>&1; then
    docker rm -f "$cluster" >/dev/null
  fi
  docker rename "$previous" "$cluster"
  docker start "$cluster" >/dev/null
}
trap rollback_container EXIT
docker compose --env-file /dev/null -f "$here/compose.production-postgres.yaml" up -d --no-build --pull never
for attempt in {1..40}; do
  if docker exec -u postgres "$cluster" pg_isready -q; then break; fi
  sleep 1
done
[[ "$(pg 'select system_identifier from pg_control_system()')" == "$system_id" ]]
[[ "$(pg "select (current_setting('ssl') = 'on' and current_setting('archive_mode') = 'on' and not pg_is_in_recovery())::int")" == 1 ]]
[[ "$(pg 'select count(*) from pg_hba_file_rules where error is not null')" == 0 ]]
[[ -z "$(docker port "$cluster")" && -z "$(ss -H -ltn sport = :5432)" ]]
trap - EXIT
printf '%s\n' '{"status":"PRODUCTION_POSTGRES_PRIVATE_HELD","systemIdentifier":"7711592703488815152","publicPort":false,"writersResumed":false}'
