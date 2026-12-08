#!/bin/bash
# Run with the AWS operator's restore credentials on a replacement machine.
set -Eeuo pipefail
umask 077

if (( $# != 5 )); then
  printf '%s\n' 'Usage: production-postgres-restore-fetch.sh MANIFEST_KEY VERSION_ID TARGET_WAL_KEY RESTORE_POINT NEW_DIRECTORY' >&2
  exit 64
fi
manifest_key=$1
version=$2
target_key=$3
point=$4
destination=$5
account=691588646557
bucket="lash-her-production-postgres-backup-$account"
prefix=production/lightsail-postgres/7711592703488815152
[[ "$manifest_key" =~ ^$prefix/base/[0-9]{8}T[0-9]{6}Z-[a-f0-9-]{36}/manifest/[a-f0-9]{64}$ ]]
[[ -n "$version" && "$version" != null ]]
[[ "$target_key" =~ ^$prefix/wal/([0-9A-F]{24})/[a-f0-9]{64}$ ]]
target_wal=${BASH_REMATCH[1]}
[[ "$point" =~ ^[a-zA-Z0-9_]{1,63}$ ]]

mkdir -m 0700 -- "$destination"
mkdir -- "$destination/wal"
get() {
  local key="$1" file="$2" digest="${1##*/}"
  shift 2
  [[ "$key" == "$prefix/"* && "$digest" =~ ^[a-f0-9]{64}$ ]]
  aws --region us-east-1 s3api get-object --bucket "$bucket" --key "$key" \
    --expected-bucket-owner "$account" --checksum-mode ENABLED "$@" "$file" > "$file.s3.json"
  jq -e '.ServerSideEncryption=="AES256" and (.VersionId|type=="string" and length>0)' "$file.s3.json" >/dev/null
  [[ "$(sha256sum -- "$file" | cut -d' ' -f1)" == "$digest" ]]
}

get "$manifest_key" "$destination/manifest.json" --version-id "$version"
backup_prefix=${manifest_key%/manifest/*}
parts=$(jq -ce --arg id "${backup_prefix##*/}" \
  'select(.format==1 and .archiveFormat=="tar.gz" and .id==$id
    and .systemIdentifier=="7711592703488815152" and (.parts|length>0)) | .parts[]' "$destination/manifest.json")
index=0
while IFS= read -r item; do
  printf -v name 'part-%05d' "$index"
  key=$(jq -er .key <<<"$item")
  digest=$(jq -er .sha256 <<<"$item")
  [[ "$(jq -er .name <<<"$item")" == "$name" && "$key" == "$backup_prefix/$name/$digest" ]]
  get "$key" "$destination/$name"
  [[ "$(wc -c < "$destination/$name" | tr -d ' ')" == "$(jq -er .bytes <<<"$item")" ]]
  cat -- "$destination/$name" >> "$destination/base.tar.gz"
  rm -- "$destination/$name"
  index=$((index + 1))
done <<<"$parts"

# This cluster uses standard 16 MiB WAL segments. Include archived history and
# retain distinct timelines if PostgreSQL needs them when selecting a branch.
start_segment=$(python3 - "$destination/manifest.json" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as source:
    ranges = json.load(source)["walRanges"]
if not ranges:
    raise SystemExit("No WAL range in backup manifest")
high, low = (int(piece, 16) for piece in ranges[0]["Start-LSN"].split("/"))
print(f"{high:08X}{low // (16 * 1024 * 1024):08X}")
PY
)
keys=$(aws --region us-east-1 s3api list-objects-v2 --bucket "$bucket" \
  --expected-bucket-owner "$account" --prefix "$prefix/wal/" --query 'Contents[].Key' --output json)
while IFS= read -r key; do
  suffix=${key#"$prefix/wal/"}
  name=${suffix%%/*}
  if [[ "$name" =~ ^[0-9A-F]{24}$ ]]; then
    segment=${name:8}
    [[ "$segment" < "$start_segment" || "$segment" > "${target_wal:8}" ]] && continue
  elif [[ ! "$name" =~ ^[0-9A-F]{8}\.history$ ]]; then
    continue
  fi
  [[ ! -e "$destination/wal/$name" ]] || { printf 'Conflicting objects for WAL %s\n' "$name" >&2; exit 1; }
  get "$key" "$destination/wal/$name"
done < <(jq -r '.[]' <<<"$keys")
[[ -s "$destination/wal/$target_wal" ]]
[[ "$(sha256sum -- "$destination/wal/$target_wal" | cut -d' ' -f1)" == "${target_key##*/}" ]]
gzip -t "$destination/base.tar.gz"
jq -n --arg point "$point" --arg key "$target_key" --arg source "$manifest_key" --arg version "$version" \
  '{recoveryTarget:$point,walObject:$key,baseManifest:$source,baseManifestVersion:$version}' > "$destination/recovery.json"
printf 'Verified base backup and WAL at %s\n' "$destination"
