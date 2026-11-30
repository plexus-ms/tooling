#!/usr/bin/env bash
# Fails when the environment image is not built on the runtime base of the
# app-nextjs template, digest and all: a build in CI has to run in the image
# that ships (actions_runners' files/ci-runner/Dockerfile).
set -euo pipefail
cd "$(dirname "$0")/.."

env_image=ansible/ci/roles/actions_runners/files/ci-runner/Dockerfile
runtime=templates/app-nextjs/files/docker/Dockerfile

# The environment image's one base, and the app's last stage, the one that ships.
ours=$(awk '/^FROM / { print $2; exit }' "$env_image")
theirs=$(awk '/^FROM / { base = $2 } END { print base }' "$runtime")
if [ "$ours" != "$theirs" ]; then
  echo "✗ $env_image is built on $ours, the runtime base of $runtime is $theirs" >&2
  exit 1
fi
