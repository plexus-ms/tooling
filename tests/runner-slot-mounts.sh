#!/usr/bin/env bash
# Fails when a slot's container mounts or carries other than its kind allows
# (actions_runners' files/ci-runner-slot): a `delivery` slot, whose jobs hold
# the deploy key, mounts nothing another job can write and carries no cache
# token; a `repo` slot mounts the pnpm store and the directories of
# executables the repo slots share, and carries the addresses and tokens of
# the host's two cache servers from the file the cache servers' role writes.
# Each runs under the memory limit of its kind, with no capability. A slot
# named for no kind starts no container. Runs the script itself, its paths
# moved into a directory of its own and docker replaced by a stub that prints
# the arguments.
set -euo pipefail
cd "$(dirname "$0")/.."

slot=ansible/ci/roles/actions_runners/files/ci-runner-slot
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/etc" "$dir/run" "$dir/turbo"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" -e "s|/etc/ci-turbo-cache/|$dir/turbo/|g" \
  -e "s|/run/ci-runner/|$dir/run/|g" -e "s|/usr/bin/docker|$dir/docker|g" "$slot" >"$dir/ci-runner-slot"
printf '#!/bin/sh\nprintf "%%s\\n" "$@"\n' >"$dir/docker"
chmod +x "$dir/docker"
printf 'IMAGE=image\nCACHE_DIR=/cache-dir\n' >"$dir/etc/slot.env"
printf 'PLX_TURBO_SHARED=http://127.0.0.1:8585\nPLX_TURBO_SHARED_TOKEN=a\n' >"$dir/turbo/slot.env"

home=/home/runner
shared="/cache-dir/corepack:$home/.cache/node/corepack
/cache-dir/mise/cache:$home/.cache/mise
/cache-dir/mise/data:$home/.local/share/mise
/cache-dir/mise/state:$home/.local/state/mise
/cache-dir/ms-playwright:$home/.cache/ms-playwright
/cache-dir/pnpm-store:/cache/pnpm-store"

failed=0
for kind in repo delivery; do
  printf 'MEMORY=1g\n' >"$dir/etc/kind-$kind.env"
  : >"$dir/run/$kind-1.env"
  args=$(sh "$dir/ci-runner-slot" "$kind-1")
  mounts=$(printf '%s\n' "$args" | awk 'prev ~ /^(-v|--volume|--mount)$/ { print } { prev = $0 }' | sort)
  env_files=$(printf '%s\n' "$args" | awk 'prev == "--env-file" { print } { prev = $0 }')
  if printf '%s\n' "$args" | grep -qE '^--(volume|mount|env-file)='; then
    echo "✗ a $kind slot mounts or reads an env file with a flag this check does not read:" >&2
    printf '%s\n' "$args" | grep -E '^--(volume|mount|env-file)=' >&2
    failed=1
    continue
  fi
  # No capability, whatever the image's user is: a raw socket would pass the
  # host's metadata rule, which is a netfilter rule.
  if [ "$(printf '%s\n' "$args" | awk 'prev == "--cap-drop" { print } { prev = $0 }')" != ALL ] ||
    printf '%s\n' "$args" | grep -qE '^--(cap-add|privileged|cap-drop=)'; then
    echo "✗ a $kind slot's container keeps capabilities (--cap-drop ALL, and no --cap-add or --privileged)" >&2
    failed=1
  fi
  if [ "$(printf '%s\n' "$args" | awk 'prev == "--memory" { print } { prev = $0 }')" != 1g ]; then
    echo "✗ a $kind slot runs without the memory limit of its kind" >&2
    failed=1
  fi
  if [ "$kind" = delivery ]; then
    if [ -n "$mounts" ] || printf '%s\n' "$args" | grep -q -e /cache-dir -e pnpm_config_store_dir -e PLX_TURBO; then
      echo "✗ a delivery slot mounts or names the host's caches:" >&2
      printf '%s\n' "$args" | grep -e /cache-dir -e pnpm_config_store_dir -e PLX_TURBO >&2 || true
      failed=1
    fi
    if printf '%s\n' "$env_files" | grep -qF "$dir/turbo/"; then
      echo "✗ a delivery slot is handed the cache servers' tokens" >&2
      failed=1
    fi
  else
    if [ "$mounts" != "$shared" ] || ! printf '%s\n' "$args" | grep -qx pnpm_config_store_dir=/cache/pnpm-store; then
      echo "✗ a repo slot mounts other than the shared caches:" >&2
      printf '%s\n' "$mounts" >&2
      failed=1
    fi
    if ! printf '%s\n' "$env_files" | grep -qxF "$dir/turbo/slot.env"; then
      echo "✗ a repo slot is not handed the cache servers' addresses and tokens (/etc/ci-turbo-cache/slot.env)" >&2
      failed=1
    fi
  fi
done

# A slot of a size, or of any name that is no kind, starts nothing.
for name in small-1 medium-1 large-1 other-1; do
  printf 'MEMORY=1g\n' >"$dir/etc/kind-${name%-*}.env"
  : >"$dir/run/$name.env"
  if out=$(sh "$dir/ci-runner-slot" "$name" 2>&1); then
    echo "✗ a slot named $name starts a container:" >&2
    printf '%s\n' "$out" >&2
    failed=1
  fi
done
exit "$failed"
