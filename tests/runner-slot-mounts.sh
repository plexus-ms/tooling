#!/usr/bin/env bash
# Fails when a slot's container mounts or carries other than its kind allows
# (actions_runners' files/ci-runner-slot): a `delivery` slot, whose jobs hold
# the deploy key, mounts nothing another job can write and carries no cache
# token; a `repo` slot mounts the pnpm store and the directories of
# executables the repo slots share, and carries the addresses and tokens of
# the host's two cache servers from the file the cache servers' role writes.
# A repo slot also sets PLAYWRIGHT_SKIP_BROWSER_GC=1, since the browsers mount
# is shared between slots and Playwright's install removes every browser no
# live checkout of its own filesystem uses: with two Playwright versions on
# one mount, tried here with the two real packages, the first job's browser
# survives the second job's install only with it set. Each runs under the
# memory limit of its kind, with no capability. A slot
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
  gc=$(printf '%s\n' "$args" | awk 'prev == "-e" && /^PLAYWRIGHT_SKIP_BROWSER_GC=/ { print } { prev = $0 }')
  if [ "$kind" = repo ] && [ "$gc" != PLAYWRIGHT_SKIP_BROWSER_GC=1 ]; then
    echo "✗ a repo slot does not set PLAYWRIGHT_SKIP_BROWSER_GC=1 where it mounts the shared browsers" >&2
    failed=1
  fi
  if [ "$kind" = delivery ] && [ -n "$gc" ]; then
    echo "✗ a delivery slot has no browsers mount and sets $gc" >&2
    failed=1
  fi
  if [ "$kind" = repo ]; then gc_env=${gc:-}; fi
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

# Two jobs of different Playwright versions on one browsers mount: the first
# job's checkout is in a container the second cannot see, so its link under the
# mount dangles, and the second job's install removes its browser unless the
# slot's environment says not to (Playwright's docs, "Stale browser removal"
# of browsers.md). The two versions name different ffmpeg revisions; the
# environment is the one the repo slot's script handed its container above.
# The platform is named, since the older package does not know every host's; PLAYWRIGHT_HOST_PLATFORM_OVERRIDE is
# undocumented and only picks which download the install makes.
pack() {
  (cd "$dir" && npm pack "playwright-core@$1" --silent >/dev/null && mkdir "pw-$1" && tar -xzf "playwright-core-$1.tgz" -C "pw-$1")
}
survives() {
  cache=$(mktemp -d -p "$dir")
  rm -rf "$dir/first" && cp -r "$dir/pw-1.65.1" "$dir/first"
  env PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 PLAYWRIGHT_BROWSERS_PATH="$cache" node "$dir/first/package/cli.js" install ffmpeg >/dev/null 2>&1
  [ -d "$cache/ffmpeg-1013" ] || { echo "✗ the first job installed no ffmpeg-1013" >&2; return 2; }
  rm -rf "$dir/first"
  env ${1:+"$1"} PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 PLAYWRIGHT_BROWSERS_PATH="$cache" node "$dir/pw-1.60.0/package/cli.js" install ffmpeg >/dev/null 2>&1
  [ -d "$cache/ffmpeg-1011" ] || { echo "✗ the second job installed no ffmpeg-1011" >&2; return 2; }
  [ -d "$cache/ffmpeg-1013" ]
}
pack 1.65.1 && pack 1.60.0 || { echo "✗ the registry is unreachable: the two Playwright versions could not be fetched" >&2; exit 1; }
# The control: without the variable the second job removes the first one's browser, so the test can fail.
if survives "" 2>/dev/null; then
  echo "✗ without PLAYWRIGHT_SKIP_BROWSER_GC the first job's browser survives: this check shows nothing" >&2
  failed=1
fi
if ! survives "${gc_env:-PLAYWRIGHT_SKIP_BROWSER_GC=}"; then
  echo "✗ with the repo slot's environment (${gc_env:-none}) the second job's install removed the first job's browser" >&2
  failed=1
fi
exit "$failed"
