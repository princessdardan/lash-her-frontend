#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ $# == 3 || $# == 4 ]] || exit 1
operation=$1
phase=$2
workspace=$3
expected=${4:-}
[[ ${GITHUB_REPOSITORY:-} == princessdardan/lash-her-course-api &&
   ${GITHUB_REPOSITORY_ID:-} == 1296925924 && ${GITHUB_REPOSITORY_OWNER_ID:-} == 8996309 &&
   ${GITHUB_REF:-} == refs/heads/main &&
   ${GITHUB_WORKFLOW_REF:-} == princessdardan/lash-her-course-api/.github/workflows/private-release-qualification.yml@refs/heads/main &&
   ${GITHUB_RUN_ATTEMPT:-} == 1 &&
   ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]{0,19}$ && ${GITHUB_SHA:-} =~ ^[a-f0-9]{40}$ &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || exit 1
manual=false
if [[ ${PRIVATE_QUALIFICATION_ENABLED:-} == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch &&
      ${GITHUB_ACTOR_ID:-} == 8996309 && ${GITHUB_TRIGGERING_ACTOR:-} == princessdardan ]]; then
  manual=true
else
  [[ ${PRIVATE_QUALIFICATION_AUTO_ENABLED:-} == true && "${GITHUB_WORKFLOW_SHA:-}" == "$GITHUB_SHA" &&
     ${PRIVATE_AUTO_TUPLE:-} =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
  if [[ ${GITHUB_EVENT_NAME:-} == workflow_run ]]; then
    [[ ${GITHUB_ACTOR_ID:-} == 8996309 && ${GITHUB_TRIGGERING_ACTOR:-} == princessdardan ]] || exit 1
  else
    [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${PRIVATE_QUALIFICATION_HINTS_ENABLED:-} == true &&
       ${PRIVATE_QUALIFICATION_HINT_BOT_ID:-} =~ ^[1-9][0-9]{0,19}$ &&
       ${PRIVATE_QUALIFICATION_HINT_BOT_ID:-} != 8996309 &&
       ${GITHUB_ACTOR_ID:-} == "$PRIVATE_QUALIFICATION_HINT_BOT_ID" ]] || exit 1
  fi
fi
case "$phase" in prepared|sealed) ;; *) exit 1 ;; esac
package=lash-her-private-course-migration
repo="ghcr.io/princessdardan/$package"
tag="$repo:qualification-$phase-$GITHUB_RUN_ID-1-$GITHUB_SHA"
artifact_type=application/vnd.lashher.private-qualification.v1
metadata=$(mktemp -d "${RUNNER_TEMP:?}/private-qualification.XXXXXXXX")
trap 'rm -rf -- "$metadata"' EXIT
gh api "users/princessdardan/packages/container/$package" | jq -e --arg name "$package" '
  .name == $name and .package_type == "container" and .visibility == "private" and .owner.id == 8996309 and
  (.repository == null or (.repository.id == 1296925924 and .repository.private == true))' >/dev/null

missing() {
  local diagnostic prefix
  diagnostic=$(<"$metadata/prior.error")
  prefix="Error response from registry: failed to resolve digest: $1: "
  [[ "$diagnostic" != *$'\n'* && "$diagnostic" == "$prefix"* ]] || return 1
  printf '%s\n' "${diagnostic#"$prefix"}" | grep -Eiq '^(manifest unknown(: manifest unknown)?|not found)$'
}

if [[ "$operation" == find || "$operation" == record ]]; then
  [[ "$manual" == false && "$phase" == sealed ]] || exit 1
  tuple_prefix=qualification-auto
  if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
    case "$(jq -er '.inputs.hint_delivery' "${GITHUB_EVENT_PATH:?}")" in
      automatic) ;;
      owner-redelivery) tuple_prefix=qualification-owner-redelivery ;;
      *) exit 1 ;;
    esac
  fi
  tuple_tag="$tuple_prefix-${PRIVATE_AUTO_TUPLE#sha256:}"
  if [[ "$operation" == record ]]; then
    [[ $# == 4 && "$expected" =~ ^sha256:[a-f0-9]{64}$ && "$(oras resolve "$tag")" == "$expected" ]] || exit 1
    if oras resolve "$repo:$tuple_tag" >"$metadata/prior" 2>"$metadata/prior.error"; then exit 1; fi
    missing "$repo:$tuple_tag"
    oras tag "$repo@$expected" "$tuple_tag" >"$metadata/tag.log"
    test "$(oras resolve "$repo:$tuple_tag")" = "$expected"
    exit 0
  fi
  [[ $# == 3 ]] || exit 1
  tag="$repo:$tuple_tag"
  if ! expected=$(oras resolve "$tag" 2>"$metadata/prior.error"); then
    missing "$tag"
    printf 'present=false\n' >> "${GITHUB_OUTPUT:?}"
    exit 0
  fi
fi

case "$operation" in
  store)
    [[ $# == 3 && -d "$workspace/evidence" ]] || exit 1
    paths=(evidence)
    if [[ $phase == sealed ]]; then
      [[ -s "$workspace/sealed/candidate-sha256" && -s "$workspace/sealed/compatibility-bundle.json" ]] || exit 1
      paths+=(sealed)
    fi
    if oras resolve "$tag" >"$metadata/prior" 2>"$metadata/prior.error"; then exit 1; fi
    missing "$tag"
    # Only these qualification outputs leave the runner, in the owning private package.
    tar -czf "$metadata/evidence.tar.gz" -C "$workspace" "${paths[@]}"
    [[ $(wc -c < "$metadata/evidence.tar.gz") -le 268435456 ]] || exit 1
    (cd "$metadata" && oras push --image-spec v1.1 --artifact-type "$artifact_type" "$tag" \
      evidence.tar.gz:application/gzip > "$metadata/push.log")
    expected=$(oras resolve "$tag")
    ;;
  restore) [[ $# == 4 ]] || exit 1 ;;
  find) ;;
  *) exit 1 ;;
esac
[[ "$expected" =~ ^sha256:[a-f0-9]{64}$ && $(oras resolve "$tag") == "$expected" ]] || exit 1
oras manifest fetch --output "$metadata/manifest.json" "$repo@$expected"
test "sha256:$(sha256sum "$metadata/manifest.json" | cut -d' ' -f1)" = "$expected"
layer=$(jq -er --arg type "$artifact_type" '
  select(.schemaVersion == 2 and .mediaType == "application/vnd.oci.image.manifest.v1+json" and .artifactType == $type) |
  select(.layers | length == 1) | .layers[0] | select(.mediaType == "application/gzip" and .urls == null and
    .annotations["org.opencontainers.image.title"] == "evidence.tar.gz" and .size > 0 and .size <= 268435456) | .digest' "$metadata/manifest.json")
[[ "$layer" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
oras blob fetch --output "$metadata/readback.tar.gz" "$repo@$layer"
[[ $(wc -c < "$metadata/readback.tar.gz") == "$(jq -r '.layers[0].size' "$metadata/manifest.json")" ]] || exit 1
test "sha256:$(sha256sum "$metadata/readback.tar.gz" | cut -d' ' -f1)" = "$layer"
test "$(oras resolve "$tag")" = "$expected"
if [[ $operation == store ]]; then
  cmp -s "$metadata/evidence.tar.gz" "$metadata/readback.tar.gz"
  printf 'digest=%s\n' "$expected" >> "${GITHUB_OUTPUT:?}"
else
  python3 -B "${BASH_SOURCE[0]%/*}/private-qualification-custody.py" "$metadata/readback.tar.gz" "$workspace"
  if [[ "$operation" == find ]]; then printf 'present=true\n' >> "${GITHUB_OUTPUT:?}"; fi
fi
