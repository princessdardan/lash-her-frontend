#!/bin/bash
# Record a fresh, archived recovery boundary for the three migrated databases.
set -Eeuo pipefail
umask 077
[[ $# == 2 && "$1" == production/lash-her-api-production-host/postgres-checkpoint && "$(id -u)" == 0 ]]
[[ "$2" =~ ^p600_[a-zA-Z0-9_]{1,58}$ ]]
exec 9>/run/lock/lash-her-release.lock
flock -n 9
root=/var/lib/lash-her/production-postgres
backup=/usr/local/libexec/lash-her/production-postgres-backup
cluster=lash-her-production-postgres
pg() { docker exec -u postgres "$cluster" psql -XAtq -v ON_ERROR_STOP=1 -d postgres -c "$1"; }
[[ "$(pg 'select system_identifier from pg_control_system()')" == 7711592703488815152 ]]
[[ "$(pg "select count(*) from pg_roles where rolcanlogin and rolname ~ '^lash_her_(frontend|course|community)_production_(runtime|migration)$'")" == 0 ]]

# A timer could already own the base lock, or a pending upload could represent
# an older backup. Accept only a freshly generated version after this boundary.
before=$(date -u +%Y%m%dT%H%M%SZ)
"$backup" base >&2
base="$(jq -ce 'select(.encryption=="AES256" and (.versionId|type=="string" and length>0))' "$root/backup-state/last-base.json")"
key=$(jq -er .key <<<"$base")
generation=$(cut -d/ -f5 <<<"$key")
[[ "${generation:0:16}" > "$before" || "${generation:0:16}" == "$before" ]]
segment=$(pg "select pg_walfile_name(pg_create_restore_point('$2'))")
[[ "$segment" =~ ^[0-9A-F]{24}$ ]]
pg 'select pg_switch_wal()' >/dev/null
ack="$root/data/lash-backup/ack/$segment"
for attempt in {1..30}; do
  "$backup" wal >&2
  if [[ -f "$ack" ]]; then break; fi
  sleep 2
done
digest=$(cat "$ack")
[[ "$digest" =~ ^[a-f0-9]{64}$ ]]
jq -n --argjson base "$base" --arg name "$2" --arg segment "$segment" --arg digest "$digest" \
  '{status:"P600_TARGET_CHECKPOINT_ARCHIVED",base:$base,restorePoint:$name,
    targetWalKey:("production/lightsail-postgres/7711592703488815152/wal/"+$segment+"/"+$digest),
    writersResumed:false}'
