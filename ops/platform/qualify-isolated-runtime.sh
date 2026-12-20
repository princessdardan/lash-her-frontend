#!/usr/bin/env bash
set -euo pipefail

# Keep each candidate's imported reference cache separate from the publisher
# and from every other candidate's cached results.
[[ $# -ge 5 ]]
prewarm_args=("$1" "$2" "$3" "$4")
shift 4

if [[ -n ${P506_PUBLISHER_BUILDER:-} ]]; then
  [[ $P506_PUBLISHER_BUILDER =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
  docker buildx rm "$P506_PUBLISHER_BUILDER"
fi

reference_builder=$(docker buildx create --driver docker-container --driver-opt default-load=true)
[[ $reference_builder =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
cleanup() {
  docker buildx rm "$reference_builder" >/dev/null 2>&1 || true
  if [[ -n ${NATIVE_REFERENCE_PENDING:-} ]]; then rm -rf -- "$NATIVE_REFERENCE_PENDING"; fi
}
unset NATIVE_REFERENCE_PENDING
trap cleanup EXIT
export BUILDX_BUILDER="$reference_builder"

if [[ -n ${SHARED_NATIVE_CACHE_ROOT:-} ]]; then
  [[ -n ${RUNNER_TEMP:-} && $SHARED_NATIVE_CACHE_ROOT == "$RUNNER_TEMP/platform-native-reference-cache" ]]
  [[ ! -L "$SHARED_NATIVE_CACHE_ROOT" ]]
  mkdir -p -m 700 "$SHARED_NATIVE_CACHE_ROOT"
  NATIVE_REFERENCE_PENDING=$(mktemp -d "$SHARED_NATIVE_CACHE_ROOT/pending.XXXXXXXX")
  export NATIVE_REFERENCE_PENDING
fi
if [[ "${prewarm_args[3]}" == --no-reference-cache ]]; then
  [[ -z ${NATIVE_REFERENCE_PENDING:-} ]]
  [[ "${prewarm_args[0]}" == gateway || "${prewarm_args[0]}" == migration ]]
  test "$(git -C "${prewarm_args[1]}" rev-parse HEAD)" = "${prewarm_args[2]}" || exit 1
else
  node "${BASH_SOURCE[0]%/*}/prewarm-candidate-runtime.mjs" "${prewarm_args[@]}"
fi
"$@"
if [[ -n ${NATIVE_REFERENCE_PENDING:-} ]]; then
  node "${BASH_SOURCE[0]%/*}/prewarm-candidate-runtime.mjs" --publish
fi
