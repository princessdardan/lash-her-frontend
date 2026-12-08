#!/bin/bash
# PostgreSQL acknowledges a WAL file only after the host uploader commits it to S3.
set -Eeuo pipefail
umask 077

spool=/var/lib/postgresql/lash-backup
source_file=${1:?missing WAL path}
name=${2:?missing WAL name}
[[ "$name" =~ ^([0-9A-F]{24}(\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ ]]
[[ -f "$source_file" ]]

read -r digest _ < <(sha256sum -- "$source_file")
ack="$spool/ack/$name"
has_ack() { [[ -f "$ack" && "$(cat -- "$ack")" == "$digest" ]]; }
if has_ack; then exit 0; fi
[[ ! -e "$ack" ]]

target="$spool/wal/$name.$digest"
if [[ ! -f "$target" ]]; then
  temporary=$(mktemp "$spool/wal/.stage.XXXXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  cp -- "$source_file" "$temporary"
  sync -- "$temporary"
  mv -T -- "$temporary" "$target"
  sync -- "$spool/wal"
fi
for attempt in {1..45}; do
  if has_ack; then exit 0; fi
  [[ ! -e "$ack" ]]
  sleep 1
done
exit 1
