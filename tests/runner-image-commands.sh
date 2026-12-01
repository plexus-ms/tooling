#!/usr/bin/env bash
# Fails when the environment image (actions_runners' files/ci-runner) lacks a
# command that a step of a job on a self-hosted runner runs. The list below
# holds every such command, each with where the image gets it:
#
#   apt PACKAGE   an apt-get install of the Dockerfile names the package
#   mise TOOL     a key of [tools] in the image's mise.toml
#   file TEXT     a line of the Dockerfile that is no comment holds the text
#                 (a download, a COPY, a RUN)
#   base          the FROM image, node's slim Debian: node with npm, npx and
#                 corepack, and Debian's essential packages
#
# It holds the steps of the reusable workflows (.github/workflows/_*.yml)
# that run off the forge's runners, the composite actions under
# .github/actions with their scripts, the image's ci-mise-install, the JS
# actions those steps use (git for actions/checkout and changesets/action, op
# for 1password/load-secrets-action, tar and gzip for actions/setup-node), and
# what plx-ci and plx spawn there: plx-ci's publish, plan (with the repo's
# turbow), display-versions and hybrid, and plx's deploy, deploy-targets,
# changeset and update.
#
#   ./tests/runner-image-commands.sh         every source is named in the Dockerfile's or mise.toml's text
#   ./tests/runner-image-commands.sh IMAGE   every command is on the PATH of a container of IMAGE
#
# What it cannot see: a command a step starts to run that is not in the list,
# which is added here by hand with the step; whether the base image really
# holds a `base` command, or a package or a step really brings its command,
# which only the second form shows; and the tools a repo pins and mise installs per job (plx, turbo,
# a repo's own node, pnpm or PostgreSQL), which are the repo's and not the
# image's.
set -euo pipefail
cd "$(dirname "$0")/.."

dir=ansible/ci/roles/actions_runners/files/ci-runner

# command          source
commands='
ssh                apt openssh-client
ssh-agent          apt openssh-client
ssh-add            apt openssh-client
git                apt git
jq                 apt jq
curl               apt curl
openssl            apt openssl
mise               file /usr/local/bin/mise
ci-mise-install    file /usr/local/bin/ci-mise-install
docker             file docker/docker
pnpm               file corepack enable
plx-ci             mise npm:@plexus-ms/cli-ci
op                 mise aqua:1password/cli
gh                 mise gh
crane              mise crane
exo                mise github:exoscale/cli
node               base
npm                base
npx                base
corepack           base
bash               base
sh                 base
awk                base
sed                base
tr                 base
tac                base
od                 base
wc                 base
tee                base
mktemp             base
mkdir              base
chmod              base
cp                 base
ln                 base
rm                 base
tar                base
gzip               base
'

list() { printf '%s\n' "$commands" | awk 'NF'; }

if [ $# -gt 0 ]; then
  mapfile -t names < <(list | awk '{ print $1 }')
  # shellcheck disable=SC2016 # expanded in the container
  docker run --rm "$1" sh -c '
    failed=0
    for c; do command -v "$c" >/dev/null || { echo "✗ the image has no $c" >&2; failed=1; }; done
    exit "$failed"' sh "${names[@]}"
  exit
fi

# The Dockerfile without its comments, its continued lines joined, and the words of its apt-get installs.
instructions=$(grep -v '^ *#' "$dir/Dockerfile")
joined=$(printf '%s\n' "$instructions" | sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}')
installed=$(printf '%s\n' "$joined" | grep -oE 'apt-get install [^&]*' | tr -s ' ' '\n')

failed=0
while read -r command kind what; do
  case $kind in
    apt) printf '%s\n' "$installed" | grep -qxF -- "$what" || why="no apt-get install of the Dockerfile names $what" ;;
    mise) grep -qE "^\"?$what\"? *=" "$dir/mise.toml" || why="the image's mise.toml has no tool $what" ;;
    file) printf '%s\n' "$instructions" | grep -qF -- "$what" || why="no instruction of the Dockerfile holds '$what'" ;;
    base) printf '%s\n' "$instructions" | grep -qE '^FROM node:[^ ]*-slim' || why="the Dockerfile is not FROM node's slim image" ;;
    *) why="no source $kind" ;;
  esac
  if [ -n "${why:-}" ]; then
    echo "✗ $command: $why ($dir)" >&2
    failed=1
    why=
  fi
done < <(list)
exit "$failed"
