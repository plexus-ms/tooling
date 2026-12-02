#!/usr/bin/env bash
# Fails unless every slot's container is told where the host's BuildKit
# service listens (actions_runners), from the one variable the service's
# configuration takes its port from: the role writes BUILDKIT_HOST from
# actions_runners_buildkit_port into slot.env, and files/ci-runner-slot hands
# it to the container, whatever its kind; a publish job reads it there, and
# builds through the runner's Docker where it is unset. Runs the slot script
# with its paths moved into a directory of its own and docker replaced by a
# stub that prints the arguments, as runner-slot-mounts.sh does.
set -euo pipefail
cd "$(dirname "$0")/.."

role=ansible/ci/roles/actions_runners
slot=$role/files/ci-runner-slot
failed=0
port='{{ actions_runners_buildkit_port }}'
if ! grep -qxF "      BUILDKIT_HOST=tcp://127.0.0.1:$port" "$role/tasks/main.yml"; then
  echo "✗ the role writes no BUILDKIT_HOST=tcp://127.0.0.1:$port into slot.env" >&2
  failed=1
fi
if ! grep -qF "address = [\"tcp://127.0.0.1:$port\"]" "$role/tasks/buildkit.yml"; then
  echo "✗ the BuildKit service listens elsewhere than tcp://127.0.0.1:$port" >&2
  failed=1
fi

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/etc" "$dir/run" "$dir/turbo"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" -e "s|/etc/ci-turbo-cache/|$dir/turbo/|g" \
  -e "s|/run/ci-runner/|$dir/run/|g" -e "s|/usr/bin/docker|$dir/docker|g" "$slot" >"$dir/ci-runner-slot"
printf '#!/bin/sh\nprintf "%%s\\n" "$@"\n' >"$dir/docker"
chmod +x "$dir/docker"
printf 'IMAGE=image\nCACHE_DIR=/cache-dir\nBUILDKIT_HOST=tcp://127.0.0.1:4321\n' >"$dir/etc/slot.env"
: >"$dir/turbo/slot.env"
for kind in repo delivery; do
  printf 'MEMORY=1g\n' >"$dir/etc/kind-$kind.env"
  : >"$dir/run/$kind-1.env"
  args=$(sh "$dir/ci-runner-slot" "$kind-1")
  if ! printf '%s\n' "$args" | grep -qx 'BUILDKIT_HOST=tcp://127.0.0.1:4321'; then
    echo "✗ a $kind slot is not given BUILDKIT_HOST" >&2
    failed=1
  fi
done
exit "$failed"
