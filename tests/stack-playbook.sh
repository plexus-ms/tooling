#!/usr/bin/env bash
# The stack playbook (plexus.platform.stack) against the Docker daemon of this
# machine, in two parts. The first runs ansible-playbook with a local
# connection, a scratch directory in place of /opt/stacks, and environments
# without a hostname, for a stack of two images built here (web and worker,
# busybox with a line or two) and a service `migrate`, every image pinned by
# digest from a throwaway registry on 127.0.0.1. The second runs it against a
# host the platform playbook prepared, for environments with a hostname: their
# ports, their routes and the proxy. Each case runs the playbook as `plx
# deploy` would, with an environment's file, and reads its last line, the
# containers and the files in the environment's directory. The vault's CLI is
# a stand-in on the PATH that reads $work/vault.
#
# The prepared host is a container of the image of host-image.sh, booted with
# systemd, in this machine's network, so that its proxy reaches the loopback
# ports the stack's containers publish here, and with this daemon's socket,
# through which the deploy user's Compose starts them. Its proxy listens on
# 127.0.0.1 alone, on ports of the run's own, and issues certificates from its
# own CA; the environments take their ports from ten free ports of the run's
# own.
#
# Run by `mise test` (its task test-ansible), on every push by the hook and
# in CI: it tests the playbook beside its source and needs no build, which is
# `test`'s and not `e2e`'s (§ 3 PLX-Repo). It needs a Docker daemon, and the
# network once for busybox:1.37 and registry:2; where no daemon answers, or
# an image is neither here nor to be pulled, it says so and passes. The second
# part needs what platform-playbook.sh needs, and the daemon's socket at
# /var/run/docker.sock; where it cannot run, it says so and passes.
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
mkdir -p "$stacks" "$work/env" "$work/vault" "$work/bin"

# Every container, network, volume and image of this run, the registry's
# and the prepared host's among them, whatever happened.
cleanup() {
  docker ps -a --format '{{.Names}}' | grep "^$run" | xargs -r docker rm -f -v >/dev/null || true
  docker network ls --format '{{.Name}}' | grep "^$run" | xargs -r docker network rm >/dev/null || true
  docker volume ls --format '{{.Name}}' | grep "^$run" | xargs -r docker volume rm >/dev/null || true
  # By reference, never by id: a run beside this one may have built the same image.
  docker image ls --digests --format '{{.Repository}}:{{.Tag}} {{.Repository}}@{{.Digest}}' | grep "/$run-" |
    tr ' ' '\n' | grep -v '<none>$' | xargs -r docker image rm >/dev/null 2>&1 || true
  docker image rm "$run:host" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

fail() {
  echo "✗ $case: $*" >&2
  [ ! -f "$work/out" ] || sed 's/^/    /' "$work/out" >&2
  exit 1
}

# The vault's CLI as the playbook calls it: `op read --no-newline op://<path>`
# prints the file $work/vault/<path> as it is.
cat >"$work/bin/op" <<'EOF'
#!/bin/sh
[ "$1 $2" = 'read --no-newline' ] || { echo "op: the stand-in reads, with --no-newline, and does not $*" >&2; exit 2; }
[ -f "$VAULT/${3#op://}" ] || { echo "[ERROR] could not read secret '$3': no such item" >&2; exit 1; }
cat "$VAULT/${3#op://}"
EOF
chmod +x "$work/bin/op"
export VAULT=$work/vault PATH=$work/bin:$PATH
# secret <pointer> <value>: the value the vault holds at the pointer.
secret() { mkdir -p "$(dirname "$VAULT/${1#op://}")" && printf '%s' "$2" >"$VAULT/${1#op://}"; }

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
# its environment HEALTH=bad (it loads .env and .env.secret); worker has no
# healthcheck and loads neither. $web_more and $migrate_more are lines added
# to the two services. Without them nothing orders migrate or puts it behind
# a profile, the shape that makes a plain `up --wait` fail.
compose() {
  cat <<EOF
services:
  web:
    image: $1
    init: true
    command: ["sleep", "3600"]
    env_file:
      - path: .env
      - path: .env.secret
        required: false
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

# environment <name> [<line>…]: the environment's file, $work/env/<name>.yaml,
# its host this machine, and the lines given after `host`.
environment() {
  { echo 'host: localhost'; printf '%s\n' "${@:2}"; } >"$work/env/$1.yaml"
}

# deploy <environment> <compose file> [arguments]: one run of the playbook, for
# the stack $stack (default $run-shop) and the environment's file $envfile
# (default $work/env/<environment>.yaml), on this machine; its exit code in
# $status, its last line in $line.
deploy() {
  status=0
  ansible-playbook -c local -e ansible_python_interpreter=auto_silent \
    -e stack_name="${stack:-$run-shop}" -e stack_environment_file="${envfile:-$work/env/$1.yaml}" -e stack_compose_file="$2" \
    -e stack_root="$stacks" "${@:3}" plexus.platform.stack </dev/null >"$work/out" 2>&1 || status=$?
  line=$(sed -n 's/^ *"msg": "\(.*\)"$/\1/p' "$work/out" | tail -1)
}

# The id of the container of a service in an environment, and its image and health.
container() { docker ps -q --filter "label=com.docker.compose.project=$run-shop-$1" --filter "label=com.docker.compose.service=$2"; }
image_of() { docker inspect --format '{{.Config.Image}}' "$(container "$1" "$2")"; }
health_of() { docker inspect --format '{{.State.Health.Status}}' "$(container "$1" "$2")"; }
# The value of a variable in the container of web in an environment, as the process sees it.
value_of() { docker exec "$(container "$1" web)" sh -c "printf %s \"\$$2\""; }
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
[ "$(stat -c %a "$stacks/$run-shop-staging")" = 750 ] || fail "the directory is not 0750"
[ "$(cat "$stacks/$run-shop-staging/.env")" = "COMPOSE_PROJECT_NAME=\"$run-shop-staging\"" ] ||
  fail ".env: $(cat "$stacks/$run-shop-staging/.env")"
[ ! -e "$stacks/$run-shop-staging/.env.secret" ] || fail ".env.secret was written for an environment without secrets"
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
[ ! -e "$stacks/$run-shop-staging/.env.prev" ] || fail ".env.prev was written, though .env did not change"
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
[ -f "$stacks/$run-shop-preview/.env" ] || fail ".env was removed"
echo "✓ $case"

case='a deploy in which nothing changed'
web_id=$(container staging web) worker_id=$(container staging worker)
deploy staging "$work/v2.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: unchanged" ] || fail "last line: $line"
! grep -q 'changed=[1-9]' "$work/out" || fail "a task reported a change"
[ "$(container staging web)" = "$web_id" ] || fail "web was re-created"
[ "$(container staging worker)" = "$worker_id" ] || fail "worker was re-created"
echo "✓ $case"

case="an environment's file the playbook cannot write"
# Each refused before anything is written: no directory for qa.
for file in 'hostname: qa.example.com' 'host: -oProxyCommand=x' 'host: localhost
env: {PORT: 3000}' 'host: localhost
secrets: {TOKEN: plain}' 'host: localhost
hostname: "qa.example.com {"' 'host: localhost
env: {PLEXUS_LOOPBACK_PORT: "3000"}' 'host: localhost
env: {TOKEN: a}
secrets: {TOKEN: op://acme/shop/qa/token}' 'host: localhost
domain: qa.example.com' '- host: localhost'; do
  printf '%s\n' "$file" >"$work/env/qa.yaml"
  deploy qa "$work/v1.yaml"
  [ "$status" != 0 ] || fail "$file: exit code 0"
  [[ $line == "$run-shop-qa: failed: 'Check the environment's file' failed: $work/env/qa.yaml is not an environment"* ]] ||
    fail "$file: last line: $line"
  [ ! -e "$stacks/$run-shop-qa" ] || fail "$file: the directory was laid out"
done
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
# A new environment: nothing laid out.
environment draft
deploy draft "$work/v1.yaml" --check --diff
[ "$line" = "$run-shop-draft: would deploy" ] || fail "a new environment: last line: $line"
[ ! -e "$stacks/$run-shop-draft" ] || fail "a new environment: the directory was laid out"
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

case='a change of a value alone'
web_id=$(container staging web)
cp "$stacks/$run-shop-staging/.env" "$work/env-before"
environment staging 'env:' '  GREETING: hello'
deploy staging "$work/no-worker.yaml"
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ "$(container staging web)" != "$web_id" ] || fail "web was not re-created"
[ "$(value_of staging GREETING)" = hello ] || fail "web does not see GREETING=hello"
[ "$(health_of staging web)" = healthy ] || fail "web is not healthy"
cmp -s "$work/env-before" "$stacks/$run-shop-staging/.env.prev" || fail ".env.prev is not the .env deployed before"
echo "✓ $case"

case='values and secrets reach the containers as written, and no secret reaches the output'
# A value that a shell, Compose and Ansible would each read otherwise, and a
# secret of two lines, with a newline at its end, as a key in the vault has.
value='a $HOME ${GREETING} "q" '\''s'\'' back\slash #x {{ lookup('\''pipe'\'', '\''id'\'') }}'
password=$'pa$$ "w0rd" \\n\n2nd-line-of-the-secret\n'
secret op://acme/shop/staging/password "$password"
secret op://acme/shop/staging/token 'token-of-the-secret'
environment staging 'env:' '  GREETING: hello' "  ODD: '${value//\'/\'\'}'" 'secrets:' \
  '  DB_PASSWORD: op://acme/shop/staging/password' '  API_TOKEN: op://acme/shop/staging/token'
leaks() { grep -c -e 2nd-line-of-the-secret -e token-of-the-secret -e 'w0rd' "$work/out" || true; }
deploy staging "$work/no-worker.yaml" -v
[ "$status" = 0 ] || fail "exit code $status"
[ "$line" = "$run-shop-staging: deployed" ] || fail "last line: $line"
[ "$(leaks)" = 0 ] || fail "a secret is in the output of a run with -v"
[ "$(value_of staging ODD)" = "$value" ] || fail "ODD is $(value_of staging ODD)"
[ "$(value_of staging DB_PASSWORD)" = "${password%$'\n'}" ] || fail "DB_PASSWORD is $(value_of staging DB_PASSWORD)"
docker exec "$(container staging web)" sh -c 'printf %s "$DB_PASSWORD"' | cmp -s - "$VAULT/acme/shop/staging/password" ||
  fail "DB_PASSWORD is not the vault's value to its last byte"
[ "$(stat -c %a "$stacks/$run-shop-staging/.env.secret")" = 600 ] || fail ".env.secret is not 0600"
! grep -q -e w0rd -e token-of-the-secret "$stacks/$run-shop-staging/.env" || fail "a secret is in .env"
secret op://acme/shop/staging/token 'token-of-the-secret, rotated'
deploy staging "$work/no-worker.yaml" --check --diff -v
[ "$line" = "$run-shop-staging: would deploy" ] || fail "a rotated secret in a dry run: last line: $line"
[ "$(leaks)" = 0 ] || fail "a secret is in the output of a dry run with --diff -v"
deploy staging "$work/no-worker.yaml" -v
[ "$line" = "$run-shop-staging: deployed" ] || fail "a rotated secret: last line: $line"
[ "$(leaks)" = 0 ] || fail "a secret is in the output of a run that rotates one"
[ "$(value_of staging API_TOKEN)" = 'token-of-the-secret, rotated' ] || fail "the rotated secret did not reach web"
[ "$(stat -c %a "$stacks/$run-shop-staging/.env.secret.prev")" = 600 ] || fail ".env.secret.prev is not 0600"
deploy staging "$work/no-worker.yaml" -v
[ "$line" = "$run-shop-staging: unchanged" ] || fail "run again: last line: $line"
[ "$(leaks)" = 0 ] || fail "a secret is in the output of a run that changes nothing"
echo "✓ $case"

case='a changed value that breaks the healthcheck, beside a rotated secret'
web_id=$(container staging web)
for file in .env .env.secret compose.yaml; do cp "$stacks/$run-shop-staging/$file" "$work/before$file"; done
secret op://acme/shop/staging/token 'token-of-the-secret, rotated twice'
environment staging 'env:' '  GREETING: hello' '  HEALTH: bad' "  ODD: '${value//\'/\'\'}'" 'secrets:' \
  '  DB_PASSWORD: op://acme/shop/staging/password' '  API_TOKEN: op://acme/shop/staging/token'
deploy staging "$work/no-worker.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: rolled back: "*unhealthy* ]] || fail "last line: $line"
for file in .env .env.secret compose.yaml; do
  cmp -s "$work/before$file" "$stacks/$run-shop-staging/$file" || fail "$file is not the one before"
done
[ "$(health_of staging web)" = healthy ] || fail "web is not healthy"
[ -z "$(value_of staging HEALTH)" ] || fail "web runs with HEALTH=$(value_of staging HEALTH)"
[ "$(value_of staging API_TOKEN)" = 'token-of-the-secret, rotated' ] || fail "web runs with the new secret"
[ "$(image_of staging web)" = "$web_v2" ] || fail "web does not run $web_v2"
echo "✓ $case"

case='a secret that cannot be read'
snapshot() { find "$stacks/$run-shop-staging" -type f -exec sha256sum {} + | sort; }
before=$(snapshot)
environment staging 'env:' '  GREETING: hello' 'secrets:' '  DB_PASSWORD: op://acme/shop/staging/missing'
deploy staging "$work/no-worker.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: failed: "*"the secret DB_PASSWORD (op://acme/shop/staging/missing) could not be read: "*"no such item" ]] ||
  fail "last line: $line"
[ "$(snapshot)" = "$before" ] || fail "a file of the environment changed"
echo "✓ $case"

case='a deploy of the files in place that fails'
# Nothing the playbook writes changes; web's data is broken by hand and web
# stopped, so that up starts it again and it never turns healthy.
environment staging 'env:' '  GREETING: hello' "  ODD: '${value//\'/\'\'}'" 'secrets:' \
  '  DB_PASSWORD: op://acme/shop/staging/password' '  API_TOKEN: op://acme/shop/staging/token'
secret op://acme/shop/staging/token 'token-of-the-secret, rotated'
before=$(snapshot)
docker exec "$(container staging web)" rm /data/migrated
docker stop -t 1 "$(container staging web)" >/dev/null
deploy staging "$work/no-worker.yaml"
[ "$status" != 0 ] || fail "exit code 0"
[[ $line == "$run-shop-staging: failed: "*unhealthy* ]] || fail "last line: $line"
[ "$(snapshot)" = "$before" ] || fail "a file of the environment changed"
docker run --rm --name "$run-probe" -v "$run-shop-staging_data:/data" busybox:1.37 sh -c 'echo ran >> /data/migrated'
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
deploy staging ''
[ "$status" != 0 ] || fail "no compose file: exit code 0"
[[ $line == "the stack: failed: "* ]] || fail "no compose file: last line: $line"
deploy nowhere "$work/v1.yaml"
[ "$status" != 0 ] || fail "no environment's file: exit code 0"
[[ $line == "$run-shop-nowhere: failed: "* ]] || fail "no environment's file: last line: $line"
cmp -s "$work/in-place.yaml" "$stacks/$run-shop-staging/compose.yaml" || fail "compose.yaml was written"
echo "✓ $case"

case='an invalid stack or environment name'
for name in "$run-Shop staging" "$run-shop pre-view" "$run-shop Staging"; do
  set -- $name
  environment "$2"
  stack=$1 deploy "$2" "$work/v1.yaml"
  [ "$status" != 0 ] || fail "$1-$2: exit code 0"
  [[ $line == "the stack: failed: "* ]] || fail "$1-$2: last line: $line"
  [ ! -e "$stacks/$1-$2" ] || fail "$1-$2: the directory was laid out"
done
environment yml
mv "$work/env/yml.yaml" "$work/env/yml.yml"
envfile=$work/env/yml.yml deploy yml "$work/v1.yaml"
[ "$status" != 0 ] || fail "yml.yml: exit code 0"
[[ $line == "the stack: failed: "* ]] || fail "yml.yml: last line: $line"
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
