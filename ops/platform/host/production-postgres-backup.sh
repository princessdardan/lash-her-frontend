#!/bin/bash
set -Eeuo pipefail
umask 077
shopt -s nullglob

root=/var/lib/lash-her/production-postgres
spool="$root/data/lash-backup"
state="$root/backup-state"
auth=/etc/lash-her/production-backup
cluster=lash-her-production-postgres
image=public.ecr.aws/aws-cli/aws-cli@sha256:6c24ad4e8cdf12defd41c7e6d2ed836e73da9cbfecc1e9d7fd148bb9f4ea5eb2
account=691588646557
bucket="lash-her-production-postgres-backup-$account"
system_id=7711592703488815152
prefix="production/lightsail-postgres/$system_id"

test "$(id -u)" = 0
mountpoint -q "$root"
[[ -z "$(docker port "$cluster")" ]]
network=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$cluster")
if [[ "$network" != none ]]; then
  [[ "$network" == lash-her-production-postgres ]]
  [[ "$(docker network inspect -f '{{.Internal}}' "$network")" == true ]]
  [[ "$(docker inspect -f '{{len .NetworkSettings.Networks}}' "$cluster")" == 1 ]]
  [[ "$(docker inspect -f '{{(index .NetworkSettings.Networks "lash-her-production-postgres").IPAddress}}' "$cluster")" == 172.29.60.2 ]]
fi

pg() { docker exec -u postgres "$cluster" psql -XAtq -v ON_ERROR_STOP=1 -d postgres -c "$1"; }

aws() {
  local directory="$1"
  shift
  docker run --rm --pull never --read-only --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,src=$auth,dst=/identity,readonly" \
    --mount "type=bind,src=/usr/local/libexec/lash-her/aws_signing_helper,dst=/usr/local/bin/aws_signing_helper,readonly" \
    --mount "type=bind,src=$directory,dst=/input,readonly" \
    --env AWS_CONFIG_FILE=/identity/aws-config --env AWS_PROFILE=lash-production-backup \
    --env AWS_EC2_METADATA_DISABLED=true --env AWS_PAGER= --env AWS_MAX_ATTEMPTS=3 \
    "$image" --cli-connect-timeout 5 --cli-read-timeout 30 "$@"
}

put() {
  local file="$1" path="$2" digest="$3" result errors expected
  [[ -f "$file" && ! -L "$file" && "$path" == "$prefix/"*"/$digest" ]]
  expected=$(openssl dgst -sha256 -binary "$file" | openssl base64 -A)
  [[ "$(sha256sum -- "$file" | cut -d' ' -f1)" == "$digest" ]]
  errors=$(mktemp "$state/.put.XXXXXXXX")
  if result=$(aws "$(dirname -- "$file")" s3api put-object --bucket "$bucket" --key "$path" \
    --body "/input/$(basename -- "$file")" --expected-bucket-owner "$account" \
    --server-side-encryption AES256 --checksum-sha256 "$expected" --if-none-match '*' 2>"$errors"); then
    rm -f -- "$errors"
    jq -ce --arg check "$expected" --arg key "$path" \
      'select(.ChecksumSHA256==$check and .ServerSideEncryption=="AES256"
        and (.VersionId|type=="string" and length>0) and .VersionId!="null")
        | {key:$key,sha256Base64:.ChecksumSHA256,versionId:.VersionId,encryption:.ServerSideEncryption}' <<<"$result"
  elif grep -Eq '\((PreconditionFailed|412)\)' "$errors"; then
    # The key includes the digest, and this writer can only create absent keys.
    # A retry after a successful PUT with a lost response uses the same key.
    rm -f -- "$errors"
    jq -cn --arg key "$path" --arg check "$expected" '{key:$key,sha256Base64:$check,alreadyStored:true}'
  else
    cat "$errors" >&2
    rm -f -- "$errors"
    return 1
  fi
}

ship_wal() {
  exec 8>"$state/wal.lock"
  flock -n 8 || return 0
  local file item name digest ack receipt temporary upload
  for file in "$spool"/wal/*; do
    item=${file##*/}
    name=${item%.*}
    digest=${item##*.}
    [[ "$name" =~ ^([0-9A-F]{24}(\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ &&
       "$digest" =~ ^[a-f0-9]{64}$ ]] || continue
    ack="$spool/ack/$name"
    if [[ -f "$ack" ]]; then
      [[ "$(cat -- "$ack")" == "$digest" ]]
    else
      upload=$(mktemp -d "$state/.wal-upload.XXXXXXXX")
      if ! install -m 0600 -- "$file" "$upload/$item" ||
         ! receipt=$(put "$upload/$item" "$prefix/wal/$name/$digest" "$digest"); then
        rm -rf -- "$upload"
        return 1
      fi
      rm -rf -- "$upload"
      temporary=$(mktemp "$spool/ack/.stage.XXXXXXXX")
      printf '%s\n' "$digest" > "$temporary"
      chmod 0644 "$temporary"
      sync -- "$temporary"
      mv -T -- "$temporary" "$ack"
      sync -- "$spool/ack"
      printf '%s\n' "$receipt" > "$state/last-wal.json"
      printf '%s\n' "$receipt"
    fi
    rm -f -- "$file"
  done
}

make_base() (
  local id="$1"
  local working="$spool/work/$id" staging="$state/building-$id"
  local container_work="/var/lib/postgresql/lash-backup/work/$id"
  local size free part digest stem
  size=$(du -sb "$root/data/18/docker" | cut -f1)
  free=$(df -PB1 "$root" | awk 'NR==2{print $4}')
  (( free > 3 * size + 1073741824 ))
  mkdir "$staging"
  trap 'rm -rf -- "$working" "$staging"' EXIT
  docker exec -u postgres "$cluster" pg_basebackup -D "$container_work" \
    --wal-method=stream --checkpoint=fast --no-password --manifest-checksums=SHA256 --label="$id"
  docker exec -u postgres "$cluster" pg_verifybackup "$container_work"
  tar -C "$working" -cf - . | gzip -1 | split -b 512M -d -a 5 - "$staging/part-"
  for part in "$staging"/part-*; do
    stem=${part##*/}
    digest=$(sha256sum -- "$part" | cut -d' ' -f1)
    jq -cn --arg path "$prefix/base/$id/$stem/$digest" --arg name "$stem" \
      --arg digest "$digest" --argjson bytes "$(stat -c %s -- "$part")" \
      '{key:$path,name:$name,sha256:$digest,bytes:$bytes}' >> "$staging/parts.jsonl"
  done
  jq -sn --slurpfile parts "$staging/parts.jsonl" --slurpfile pg "$working/backup_manifest" \
    --arg id "$id" --arg system "$system_id" --arg time "$(date -u +%FT%TZ)" \
    '{format:1,id:$id,systemIdentifier:$system,createdAt:$time,parts:$parts,
      walRanges:$pg[0]["WAL-Ranges"],archiveFormat:"tar.gz"}' > "$staging/manifest.json"
  rm -- "$staging/parts.jsonl"
  sync -- "$staging"/part-* "$staging/manifest.json" "$staging"
  mv -T -- "$staging" "$state/pending-$id"
  sync -- "$state"
  rm -rf -- "$working"
  trap - EXIT
)

ship_base() {
  exec 9>"$state/base.lock"
  flock -n 9 || return 0
  local id folder entry filename key digest manifest parts
  local pending=("$state"/pending-*)
  if (( ${#pending[@]} == 0 )); then
    id="$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid)"
    make_base "$id"
    pending=("$state/pending-$id")
  fi
  for folder in "${pending[@]}"; do
    id=${folder##*/pending-}
    [[ "$id" =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9-]{36}$ && ! -L "$folder" ]]
    manifest="$folder/manifest.json"
    parts=$(jq -ce --arg id "$id" --arg system "$system_id" \
      'select(.id==$id and .systemIdentifier==$system and (.parts|length>0)) | .parts[]' "$manifest")
    while IFS= read -r entry; do
      filename=$(jq -er .name <<<"$entry")
      [[ "$filename" =~ ^part-[0-9]{5}$ ]]
      key=$(jq -er .key <<<"$entry")
      digest=$(jq -er .sha256 <<<"$entry")
      put "$folder/$filename" "$key" "$digest"
    done <<<"$parts"
    digest=$(sha256sum -- "$manifest" | cut -d' ' -f1)
    put "$manifest" "$prefix/base/$id/manifest/$digest" "$digest" > "$state/last-base.json.tmp"
    mv -T -- "$state/last-base.json.tmp" "$state/last-base.json"
    sync -- "$state/last-base.json" "$state"
    cat "$state/last-base.json"
    rm -rf -- "$folder"
  done
}

[[ "$(pg 'select system_identifier from pg_control_system()')" == "$system_id" ]]
case "${1:-}" in
  identity) aws "$state" sts get-caller-identity ;;
  refuse-read)
    path=${2:?missing exact object key}
    [[ "$path" == "$prefix/"* ]]
    error=$(mktemp "$state/.read.XXXXXXXX")
    trap 'rm -f -- "$error"' EXIT
    if aws "$state" s3api head-object --bucket "$bucket" --key "$path" \
      --expected-bucket-owner "$account" >/dev/null 2>"$error"; then
      echo 'Unexpected read authorization' >&2
      exit 1
    fi
    grep -Eq '\((AccessDenied|403|Forbidden)\)' "$error"
    printf '%s\n' 'S3 read refused'
    ;;
  wal|base)
    [[ "$(pg "select (current_setting('archive_mode')='on' and not pg_is_in_recovery())::int")" == 1 ]]
    if [[ "$1" == wal ]]; then ship_wal; else ship_base; fi
    ;;
  *) exit 64 ;;
esac
