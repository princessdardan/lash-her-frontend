#!/usr/bin/env bash
set -euo pipefail
umask 077
directory=$(mktemp -d "${RUNNER_TEMP:?}/public-proof-oras.XXXXXXXX")
archive="$directory/oras.tar.gz"
curl --fail --silent --show-error --location --retry 3 --retry-all-errors --retry-max-time 60 --connect-timeout 10 --max-time 90 --max-filesize 25000000   https://github.com/oras-project/oras/releases/download/v1.5.0/oras_1.5.0_linux_amd64.tar.gz -o "$archive"
printf '%s  %s\n' a3f9600ede822fa0eacc1160cb27243c1253f62cf2ddada7bebe203c551e6bb6 "$archive" | sha256sum -c - >/dev/null
tar -xzf "$archive" -C "$directory" oras
rm -- "$archive"
printf '%s\n' "$directory"
