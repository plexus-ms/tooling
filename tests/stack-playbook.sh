#!/usr/bin/env bash
# The stack playbook (plexus.platform.stack) against the Docker daemon of this
# machine: ansible-playbook on localhost with a local connection, a scratch
# directory in place of /opt/stacks, and a stack of two images built here
# (web and worker, busybox with a line or two) and a service `migrate`, every
# image pinned by digest from a throwaway registry on 127.0.0.1. Each case
# runs the playbook as `plx deploy` would and reads its last line, the
# containers and the files in the environment's directory.
#
# Run by `mise test` (its task test-ansible), on every push by the hook and
# in CI: it tests the playbook beside its source and needs no build, which is
# `test`'s and not `e2e`'s (§ 3 PLX-Repo). It needs a Docker daemon, and the
# network once for busybox:1.37 and registry:2; where no daemon answers, or
# an image is neither here nor to be pulled, it says so and passes.
# Everything it creates is named plxstack-<pid>… (the registry's image
# references carry 127.0.0.1:<port>/ before it), publishes on 127.0.0.1 only,
# and is removed when it ends, whether a case failed or not.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
  echo "stack-playbook: no Docker daemon reachable; skipped"
  exit 0
fi

# The two base images, from this machine or pulled once: without either, and
# without the network to pull it, the test cannot run.
for base in busybox:1.37 registry:2; do
  docker image inspect "$base" >/dev/null 2>&1 || docker pull -q "$base" >/dev/null 2>&1 || {
    echo "stack-playbook: $base is not on this machine and could not be pulled; skipped"
    exit 0
  }
done

run=plxstack-$$
work=$(mktemp -d)
stacks=$work/stacks

# Every container, network, volume and image of this run, the registry's
# among them, whatever happened.
cleanup() {
  docker ps -a --format '{{.Names}}' | grep "^$run" | xargs -r docker rm -f -v >/dev/null || true
  docker network ls --format '{{.Name}}' | grep "^$run" | xargs -r docker network rm >/dev/null || true
  docker volume ls --format '{{.Name}}' | grep "^$run" | xargs -r docker volume rm >/dev/null || true
  # By reference, never by id: a run beside this one may have built the same image.
  docker image ls --digests --format '{{.Repository}}:{{.Tag}} {{.Repository}}@{{.Digest}}' | grep "/$run-" |
    tr ' ' '\n' | grep -v '<none>$' | xargs -r docker image rm >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

fail() {
  echo "✗ $case: $*" >&2
  [ ! -f "$work/out" ] || sed 's/^/    /' "$work/out" >&2
  exit 1
}

# The registry the images are pinned from, its storage an anonymous volume.
docker run -d --rm --name "$run-registry" -p 127.0.0.1::5000 registry:2 >/dev/null
port=$(docker port "$run-registry" 5000/tcp | head -1 | sed 's/.*://')

# image <name:tag> <dockerfile> [build args…]: built, pushed, and printed as name@digest.
image() {
  local tag=127.0.0.1:$port/$run-$1 dockerfile=$2
  shift 2
  printf '%s\n' "$dockerfile" | docker build -q "$@" -t "$tag" - >/dev/null
  docker push -q "$tag" >/dev/null
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$tag" | grep -m1 "^${tag%:*}@"
}
web_dockerfile='FROM busybox:1.37
ARG VERSION
RUN echo "$VERSION" > /version'
worker_dockerfile='FROM busybox:1.37
LABEL org.opencontainers.image.title=worker'
web_v1=$(image web:v1 "$web_dockerfile" --build-arg VERSION=v1)
web_v2=$(image web:v2 "$web_dockerfile" --build-arg VERSION=v2)
web_broken=$(image web:broken "$web_dockerfile" --build-arg VERSION=broken)
worker=$(image worker:v1 "$worker_dockerfile")

# compose <web image> [migrate's shell command]: the stack's rendered compose
# file. migrate adds a line to /data/migrated in the shared volume; web turns
# healthy once there is one, and never where its image says it is broken or
# its environment HEALTH=bad (it loads .env); worker has no healthcheck.
# $web_more and $migrate_more are lines added to the two services. Without
# them nothing orders migrate or puts it behind a profile, the shape that makes
# a plain `up --wait` fail.
compose() {
  cat <<EOF
services:
  web:
    image: $1
    init: true
    command: ["sleep", "3600"]
    env_file: [.env]
    volumes: [data:/data]
    healthcheck:
      test: ["CMD-SHELL", "test -f /data/migrated && ! grep -qx broken /version && ! printenv HEALTH | grep -qx bad"]
      interval: 1s
      retries: 3
${web_more:-}
  worker:
    image: $worker
    init: true
    command: ["sleep", "3600"]
  migrate:
    image: $1
    command: ["sh", "-c", "${2:-echo ran >> /data/migrated}"]
    volumes: [data:/data]
${migrate_more:-}
volumes:
  data:
EOF
}

# environment <name>: its directory and .env, as the platform playbook lays them out.
environment() {
  mkdir -p "$stacks/$run-shop-$1"
  printf 'COMPOSE_PROJECT_NAME=%s\n' "$run-shop-$1" >"$stacks/$run-shop-$1/.env"
}

# deploy <environment> <compose file> [arguments]: one run of the playbook, for
# the stack $stack (default $run-shop); its exit code in $status, its last
# line in $line.
deploy() {
  status=0
  ansible-playbook -i localhost, -c local -e ansible_python_interpreter=auto_silent \
    -e stack_name="${stack:-$run-shop}" -e stack_environment="$1" -e stack_compose_file="$2" -e stack_root="$stacks" \
    "${@:3}" plexus.platform.stack </dev/null >"$work/out" 2>&1 || status=$?
  line=$(sed -n 's/^ *"msg": "\(.*\)"$/\1/p' "$work/out" | tail -1)
}

# The id of the container of a service in an environment, and its image and health.
container() { docker ps -q --filter "label=com.docker.compose.project=$run-shop-$1" --filter "label=com.docker.compose.service=$2"; }
image_of() { docker inspect --format '{{.Config.Image}}' "$(container "$1" "$2")"; }
health_of() { docker inspect --format '{{.State.Health.Status}}' "$(container "$1" "$2")"; }
# How often migrate has run in an environment, read from its volume.
migrations() {
  docker run --rm --name "$run-probe" -v "$run-shop-$1_data:/data" busybox:1.37 sh -c 'cat /data/migrated 2>/dev/null' | wc -l
}

case='a first deploy'
environment staging
compose "$web_v1" >"$work/v1.yaml"
deploy staging "$work/v1.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ "$(image_of staging web)" = "$web_v1" ] || fail "web does not run $web_v1"
[ "$(health_of staging web)" = healthy ] || fail "web is not healthy"
[ "$(image_of staging worker)" = "$worker" ] || fail "worker does not run $worker"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run-shop-staging" --filter label=com.docker.compose.service=migrate)" ] ||
  fail "migrate left a container"
[ "$(migrations staging)" = 1 ] || fail "migrate ran $(migrations staging) times"
cmp -s "$work/v1.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml is not the file deployed"
echo "✓ $case"

case='a deploy that changes one image'
compose "$web_v2" >"$work/v2.yaml"
web_id=$(container staging web) worker_id=$(container staging worker)
deploy staging "$work/v2.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ "$(image_of staging web)" = "$web_v2" ] || fail "web does not run $web_v2"
[ "$(container staging web)" != "$web_id" ] || fail "web was not re-created"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
cmp -s "$work/v1.yaml" "$stacks/$run-shop-staging/compose.yaml.prev" || fail "compose.yaml.prev is not the file deployed before"
echo "✓ $case"

case='a deploy whose healthcheck fails'
compose "$web_broken" >"$work/broken.yaml"
worker_id=$(container staging worker)
deploy staging "$work/broken.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: rolled back: "*unhealthy* ]] || fail "last line: $line"
[ "$(image_of staging web)" = "$web_v2" ] || fail "web does not run $web_v2 again"
[ "$(health_of staging web)" = healthy ] || fail "web is not healthy"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
cmp -s "$work/v2.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml is not the previous file"
echo "✓ $case"

case='a deploy whose migrate fails'
compose "$web_v1" 'echo applying; echo no such table: orders >&2; exit 3' >"$work/migrate-fails.yaml"
web_id=$(container staging web) worker_id=$(container staging worker)
deploy staging "$work/migrate-fails.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: rolled back: "*"migrate exited 3: no such table: orders" ]] || fail "last line: $line"
[ "$(container staging web)" = "$web_id" ] || fail "web was re-created"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
cmp -s "$work/v2.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml is not the previous file"
# What migrate wrote last, to stdout where it wrote nothing to stderr; never Compose's own lines.
compose "$web_v1" 'echo applying 0002_orders; exit 4' >"$work/migrate-fails.yaml"
deploy staging "$work/migrate-fails.yaml"
[[ $line == "$run-shop-staging: rolled back: "*"migrate exited 4: applying 0002_orders" ]] || fail "last line, stdout only: $line"
compose "$web_v1" 'exit 5' >"$work/migrate-fails.yaml"
deploy staging "$work/migrate-fails.yaml"
[[ $line == "$run-shop-staging: rolled back: "*"migrate exited 5 and wrote nothing" ]] || fail "last line, no output: $line"
# A logfmt line of migrate's own, like Compose's warnings in form, is migrate's.
compose "$web_v1" "printf 'time=\\\\0422026-01-01T00:00:00Z\\\\042 level=error msg=\\\\042db down\\\\042\\\\n' >&2; exit 6" >"$work/migrate-fails.yaml"
deploy staging "$work/migrate-fails.yaml"
[[ $line == "$run-shop-staging: rolled back: "*'migrate exited 6: time=\"2026-01-01T00:00:00Z\" level=error msg=\"db down\"' ]] || fail "last line, logfmt: $line"
echo "✓ $case"

case='a first deploy that fails'
environment preview
deploy preview "$work/broken.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-preview: failed: "*unhealthy* ]] || fail "last line: $line"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run-shop-preview")" ] || fail "containers left running"
[ ! -e "$stacks/$run-shop-preview/compose.yaml" ] || fail "compose.yaml left in place"
echo "✓ $case"

case='a deploy in which nothing changed'
web_id=$(container staging web) worker_id=$(container staging worker)
deploy staging "$work/v2.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: unchanged" ] || fail "last line: $line"
grep -q 'localhost *: ok=[0-9]* *changed=0 ' "$work/out" || fail "a task reported a change"
[ "$(container staging web)" = "$web_id" ] || fail "web was re-created"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
echo "✓ $case"

case='an environment without its directory, then without .env'
deploy qa "$work/v1.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-qa: failed: "*"$stacks/$run-shop-qa is not there"* ]] || fail "last line: $line"
mkdir "$stacks/$run-shop-qa"
deploy qa "$work/v1.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-qa: failed: "*"$stacks/$run-shop-qa/.env is not there"* ]] || fail "last line: $line"
[ ! -e "$stacks/$run-shop-qa/compose.yaml" ] || fail "compose.yaml was written"
echo "✓ $case"

case='a dry run (--check)'
web_id=$(container staging web) worker_id=$(container staging worker)
cp "$stacks/$run-shop-staging/compose.yaml.prev" "$work/prev.yaml"
deploy staging "$work/v1.yaml" --check --diff
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: would deploy" ] || fail "last line: $line"
grep -q '^-    image: '"$web_v2"'$' "$work/out" || fail "no diff of compose.yaml"
cmp -s "$work/v2.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml was written"
cmp -s "$work/prev.yaml" "$stacks/$run-shop-staging/compose.yaml.prev" || fail "compose.yaml.prev was written"
[ "$(container staging web)" = "$web_id" ] || fail "web was re-created"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
! sed -n '/Pull the images\]/,/^$/p; /Bring the stack up\]/,/^$/p' "$work/out" | grep -q '^\(ok\|changed\|included\):' ||
  fail "a Compose task ran"
echo "✓ $case"

case='a stack whose only service is migrate'
environment oneshot
cat >"$work/oneshot.yaml" <<EOF
services:
  migrate:
    image: $web_v1
    command: ["sh", "-c", "echo ran >> /data/migrated"]
    volumes: [data:/data]
volumes:
  data:
EOF
deploy oneshot "$work/oneshot.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-oneshot: deployed" ] || fail "last line: $line"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run-shop-oneshot")" ] || fail "containers left running"
[ "$(migrations oneshot)" = 1 ] || fail "migrate ran $(migrations oneshot) times"
deploy oneshot "$work/oneshot.yaml"
[ "$status" = 0 ] || fail "exit code $status, run again"
[ "$line" = "$run-shop-oneshot: unchanged" ] || fail "last line, run again: $line"
[ "$(migrations oneshot)" = 1 ] || fail "migrate ran $(migrations oneshot) times, run again"
# Something the project still runs, by hand, is taken down; that is a change.
docker compose --project-directory "$stacks/$run-shop-oneshot" -p "$run-shop-oneshot" up -d migrate >/dev/null 2>&1
deploy oneshot "$work/oneshot.yaml"
[ "$line" = "$run-shop-oneshot: deployed" ] || fail "last line, after a container started by hand: $line"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run-shop-oneshot")" ] || fail "containers left"
deploy oneshot "$work/oneshot.yaml"
[ "$line" = "$run-shop-oneshot: unchanged" ] || fail "last line, run again after the take-down: $line"
echo "✓ $case"

case='a stack with no services'
environment empty
printf 'services: {}\n' >"$work/empty.yaml"
deploy empty "$work/empty.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-empty: deployed" ] || fail "last line: $line"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run-shop-empty")" ] || fail "containers created"
deploy empty "$work/empty.yaml"
[ "$status" = 0 ] || fail "exit code $status, run again"
[ "$line" = "$run-shop-empty: unchanged" ] || fail "last line, run again: $line"
echo "✓ $case"

# shape <environment> <compose file>: deployed twice, migrate runs once and the stack comes up healthy.
shape() {
  deploy "$1" "$2"
  [ "$status" = 0 ] || fail "exit code $status"
  [ "$line" = "$run-shop-$1: deployed" ] || fail "last line: $line"
  [ "$(health_of "$1" web)" = healthy ] || fail "web is not healthy"
  [ "$(migrations "$1")" = 1 ] || fail "migrate ran $(migrations "$1") times"
  deploy "$1" "$2"
  [ "$status" = 0 ] || fail "exit code $status, run again"
  [ "$line" = "$run-shop-$1: unchanged" ] || fail "last line, run again: $line"
  [ "$(migrations "$1")" = 1 ] || fail "migrate ran $(migrations "$1") times, run again"
}

case='a migrate behind the profile migrate'
environment profiled
migrate_more='    profiles: ["migrate"]' compose "$web_v1" >"$work/profiled.yaml"
shape profiled "$work/profiled.yaml"
echo "✓ $case"

case='a service that depends on the completion of migrate'
environment ordered
web_more='    depends_on: {migrate: {condition: service_completed_successfully}}' compose "$web_v1" >"$work/ordered.yaml"
shape ordered "$work/ordered.yaml"
echo "✓ $case"

case='a deploy that drops a service'
compose "$web_v2" | sed '/^  worker:/,/^  migrate:/{/^  migrate:/!d}' >"$work/no-worker.yaml"
web_id=$(container staging web)
deploy staging "$work/no-worker.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run-shop-staging" --filter label=com.docker.compose.service=worker)" ] ||
  fail "worker is still there"
[ "$(container staging web)" = "$web_id" ] || fail "web was re-created"
echo "✓ $case"

case='a change of .env alone'
web_id=$(container staging web)
printf 'GREETING=hello\n' >>"$stacks/$run-shop-staging/.env"
deploy staging "$work/no-worker.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ "$(container staging web)" != "$web_id" ] || fail "web was not re-created"
[ "$(health_of staging web)" = healthy ] || fail "web is not healthy"
echo "✓ $case"

case='a deploy of the file in place that fails'
cp "$stacks/$run-shop-staging/compose.yaml.prev" "$work/prev.yaml"
printf 'HEALTH=bad\n' >>"$stacks/$run-shop-staging/.env"
deploy staging "$work/no-worker.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: failed: "*unhealthy* ]] || fail "last line: $line"
cmp -s "$work/no-worker.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml was changed"
cmp -s "$work/prev.yaml" "$stacks/$run-shop-staging/compose.yaml.prev" || fail "compose.yaml.prev was changed"
echo "✓ $case"

case='a first deploy whose migrate fails, beside a container of the project'
environment stray
printf 'services:\n  stray:\n    image: %s\n    init: true\n    command: ["sleep", "3600"]\n' "$worker" >"$work/stray.yaml"
docker compose -p "$run-shop-stray" -f "$work/stray.yaml" up -d >/dev/null 2>&1
compose "$web_v1" 'exit 3' >"$work/migrate-fails.yaml"
deploy stray "$work/migrate-fails.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-stray: failed: "*"migrate exited 3 and wrote nothing" ]] || fail "last line: $line"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run-shop-stray")" ] || fail "containers left running"
[ ! -e "$stacks/$run-shop-stray/compose.yaml" ] || fail "compose.yaml left in place"
echo "✓ $case"

case='invalid variables'
cp "$stacks/$run-shop-staging/compose.yaml" "$work/in-place.yaml"
deploy staging "$work/v1.yaml" -i 127.0.0.1,
[ "$status" != 0 ] || fail "two hosts: exit code 0"
[[ $line == "the stack: failed: "* ]] || fail "two hosts: last line: $line"
deploy staging ''
[ "$status" != 0 ] || fail "no compose file: exit code 0"
[[ $line == "the stack: failed: "* ]] || fail "no compose file: last line: $line"
cmp -s "$work/in-place.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml was written"
echo "✓ $case"

case='an invalid stack or environment name'
for name in "$run-Shop staging" "$run-shop pre-view" "$run-shop Staging"; do
  set -- $name
  mkdir -p "$stacks/$1-$2" && touch "$stacks/$1-$2/.env"
  stack=$1 deploy "$2" "$work/v1.yaml"
  [ "$status" != 0 ] || fail "$1-$2: exit code 0"
  [[ $line == "the stack: failed: "* ]] || fail "$1-$2: last line: $line"
  [ ! -e "$stacks/$1-$2/compose.yaml" ] || fail "$1-$2: compose.yaml was written"
done
echo "✓ $case"

case='a deploy that leaves no service to start'
deploy profiled "$work/oneshot.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-profiled: deployed" ] || fail "last line: $line"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run-shop-profiled")" ] || fail "containers left running"
echo "✓ $case"

# The lowest community.docker the collection's galaxy.yml accepts runs a
# whole deploy, migrate among it: where Ansible already has a version in the
# range, as the ansible package brings one, ansible-galaxy installs no other,
# so the lowest is what a job or a person may run with. It comes from Galaxy
# once per run, before the collections path, and the case says so and passes
# where it cannot be fetched.
case='a deploy with the lowest community.docker the collection accepts'
lowest=$(sed -n 's/^ *community\.docker: *">=\([0-9.]*\)".*/\1/p' ansible/platform/galaxy.yml)
[ -n "$lowest" ] || fail "ansible/platform/galaxy.yml names no lowest community.docker"
if ansible-galaxy collection install --no-deps -p "$work/lowest" "community.docker:==$lowest" </dev/null >"$work/out" 2>&1; then
  environment lowest
  ANSIBLE_COLLECTIONS_PATH="$work/lowest:$ANSIBLE_COLLECTIONS_PATH" deploy lowest "$work/v1.yaml"
  [ "$status" = 0 ] || fail "community.docker $lowest: exit code $status"
  [ "$line" = "$run-shop-lowest: deployed" ] || fail "community.docker $lowest: last line: $line"
  [ "$(migrations lowest)" = 1 ] || fail "community.docker $lowest: migrate ran $(migrations lowest) times"
  echo "✓ $case ($lowest)"
else
  echo "stack-playbook: community.docker $lowest could not be fetched from Galaxy; $case skipped"
fi
