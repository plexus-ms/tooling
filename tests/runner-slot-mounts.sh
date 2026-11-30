#!/usr/bin/env bash
# Fails when a slot's container mounts other than its size allows
# (actions_runners' files/ci-runner-slot): a small slot, whose jobs hold the
# deploy and publish secrets, mounts nothing of the host's cache, the pnpm
# store included; a medium or large slot mounts the pnpm store and the
# directories of executables those sizes share. Runs the script itself, its
# paths moved into a directory of its own and docker replaced by a stub that
# prints the arguments.
set -euo pipefail
cd "$(dirname "$0")/.."

slot=ansible/ci/roles/actions_runners/files/ci-runner-slot
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/etc" "$dir/run"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" -e "s|/run/ci-runner/|$dir/run/|g" \
  -e "s|/usr/bin/docker|$dir/docker|g" "$slot" >"$dir/ci-runner-slot"
printf '#!/bin/sh\nprintf "%%s\\n" "$@"\n' >"$dir/docker"
chmod +x "$dir/docker"
printf 'IMAGE=image\nCACHE_DIR=/cache-dir\n' >"$dir/etc/slot.env"

home=/home/runner
shared="/cache-dir/corepack:$home/.cache/node/corepack
/cache-dir/mise/cache:$home/.cache/mise
/cache-dir/mise/data:$home/.local/share/mise
/cache-dir/mise/state:$home/.local/state/mise
/cache-dir/ms-playwright:$home/.cache/ms-playwright
/cache-dir/pnpm-store:/cache/pnpm-store"

failed=0
for size in small medium large; do
  printf 'MEMORY=1g\n' >"$dir/etc/size-$size.env"
  : >"$dir/run/$size-1.env"
  args=$(sh "$dir/ci-runner-slot" "$size-1")
  mounts=$(printf '%s\n' "$args" | awk 'prev ~ /^(-v|--volume|--mount)$/ { print } { prev = $0 }' | sort)
  if printf '%s\n' "$args" | grep -qE '^--(volume|mount)='; then
    echo "✗ a $size slot mounts with a flag this check does not read:" >&2
    printf '%s\n' "$args" | grep -E '^--(volume|mount)=' >&2
    failed=1
    continue
  fi
  if [ "$size" = small ]; then
    if [ -n "$mounts" ] || printf '%s\n' "$args" | grep -q -e /cache-dir -e pnpm_config_store_dir; then
      echo "✗ a small slot mounts or names the host's cache:" >&2
      printf '%s\n' "$args" | grep -e /cache-dir -e pnpm_config_store_dir >&2 || true
      failed=1
    fi
  else
    if [ "$mounts" != "$shared" ] || ! printf '%s\n' "$args" | grep -qx pnpm_config_store_dir=/cache/pnpm-store; then
      echo "✗ a $size slot mounts other than the shared caches:" >&2
      printf '%s\n' "$mounts" >&2
      failed=1
    fi
  fi
done
exit "$failed"
