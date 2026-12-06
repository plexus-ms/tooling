#!/usr/bin/env bash
# The platform playbook (plexus.platform.playbook) against hosts that are
# containers of this machine's Docker daemon: Debian with systemd, sudo, and
# Caddy's binary and unit as its package installs them, reached by Ansible's
# docker connection. It runs the platform layer's roles (--tags platform) but
# caddy, whose apt repository would need the network on every run, and reads
# users, directories, sudo rules, the proxy's routes as curl on the host gets
# them, and the files of a deployment. A host's `docker` is a stand-in that
# records its arguments, so that a run that starts or re-creates nothing can be
# seen to: the hosts have no Docker daemon of their own.
#
# Run by `mise test` (its task test-ansible), beside the stack playbook's
# test. It needs a Docker daemon that lets a container run systemd (the
# capability SYS_ADMIN, AppArmor unconfined, a cgroup namespace of its own),
# and the network once for debian:13, caddy:2 and Debian's packages; where
# either is missing, it says so and passes. Every container and image it
# creates is named plxplatform-<pid>…, publishes no port, and is removed when
# it ends, whether a case failed or not.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
  echo "platform-playbook: no Docker daemon reachable; skipped"
  exit 0
fi

run=plxplatform-$$
work=$(mktemp -d)

cleanup() {
  docker ps -a --format '{{.Names}}' | grep "^$run" | xargs -r docker rm -f -v >/dev/null || true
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

# The host's image: what a Debian host has when the platform layer's roles run
# on it, the proxy included, and the stand-in for docker.
mkdir "$work/image"
cat >"$work/image/Dockerfile" <<'EOF'
FROM caddy:2 AS caddy
FROM debian:13
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      systemd systemd-sysv python3 sudo curl >/dev/null && rm -rf /var/lib/apt/lists/*
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY caddy.service /etc/systemd/system/caddy.service
COPY docker /usr/local/bin/docker
RUN useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy \
 && mkdir /etc/caddy && printf ':80 {\n\trespond "the package default"\n}\n' >/etc/caddy/Caddyfile \
 && systemctl enable caddy
CMD ["sh", "-c", "mount -o remount,rw /sys/fs/cgroup && exec /sbin/init"]
EOF
# The unit of Caddy's Debian package, without its sandboxing.
cat >"$work/image/caddy.service" <<'EOF'
[Unit]
Description=Caddy
After=network.target
[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
[Install]
WantedBy=multi-user.target
EOF
cat >"$work/image/docker" <<'EOF'
#!/bin/sh
echo "$*" >>/var/log/docker-calls
EOF
chmod +x "$work/image/docker"
if ! docker build -q -t "$run:host" "$work/image" >"$work/build" 2>&1; then
  echo "platform-playbook: the host's image could not be built (debian:13, caddy:2 or Debian's packages not to be had); skipped"
  sed 's/^/    /' "$work/build"
  exit 0
fi

# host <name>: a host started from the image, booted, with its inventory at
# $work/<name>.yml; the name is the container's, $run-<name>.
host() {
  docker run -d --name "$run-$1" --hostname "$1" --cgroupns=private --cap-add SYS_ADMIN \
    --security-opt apparmor=unconfined --tmpfs /run --tmpfs /run/lock -e container=docker "$run:host" >/dev/null
  if ! timeout 60 docker exec "$run-$1" systemctl is-system-running --wait >/dev/null 2>&1 &&
    ! docker exec "$run-$1" systemctl is-active -q caddy 2>/dev/null; then
    echo "platform-playbook: systemd does not boot in a container on this Docker daemon; skipped"
    exit 0
  fi
  cat >"$work/$1.yml" <<EOF
platform:
  hosts:
    $1:
      ansible_connection: community.docker.docker
      ansible_host: $run-$1
      ansible_python_interpreter: /usr/bin/python3
      plexus_deploy_user: plexus
EOF
}

# play <name> [arguments]: one run of the platform layer on the host, or of the
# roles $tags names; its exit code in $status, its output in $work/out.
play() {
  status=0
  timeout 600 ansible-playbook -i "$work/$1.yml" --tags "${tags:-platform}" --skip-tags caddy "${@:2}" \
    plexus.platform.playbook </dev/null >"$work/out" 2>&1 || status=$?
}

# on <name> <command…>: a command on the host as root; as <user> <name> <command…>: as that user.
on() { docker exec "$run-$1" "${@:2}"; }
as() { docker exec -u "$1" "$run-$2" "${@:3}"; }
# get <name> <hostname> <path>: the status and body of a request the proxy serves on the host.
get() { on "$1" curl -s -m 5 -w ' %{http_code}' -H "Host: $2" "http://127.0.0.1$3" || true; }
# backend <name> <port> <body>: a service on 127.0.0.1:<port> of the host that answers / and /healthz with <body>.
backend() {
  on "$1" sh -c "mkdir -p /srv/$2 && printf %s '$3' >/srv/$2/index.html && cp /srv/$2/index.html /srv/$2/healthz"
  on "$1" systemd-run -q --unit "backend-$2" python3 -m http.server -b 127.0.0.1 -d "/srv/$2" "$2"
  for _ in $(seq 50); do on "$1" curl -s -o /dev/null "http://127.0.0.1:$2/" && return; sleep 0.1; done
}
# snapshot <name> <path…>: every file below the paths with owner, mode, size, time and content.
snapshot() {
  on "$1" sh -c 'find "$@" -exec stat -c "%n %U:%G %a %s %Y" {} + | sort; find "$@" -type f -exec sha256sum {} + | sort' - "${@:2}"
}

# fragment <name> <file> <text>: a route fragment, written by the deploy user as the stack playbook writes one.
fragment() { printf '%s\n' "$3" | docker exec -i -u plexus "$run-$1" sh -c "cat >/etc/caddy/stacks/$2"; }

case='a dry run on a fresh host, before the proxy is installed'
host fresh
# The caddy role, which installs the binary, changes nothing in a dry run.
on fresh mv /usr/bin/caddy /usr/bin/caddy.away
play fresh --check
[ "$status" = 0 ] || fail "exit code $status"
on fresh mv /usr/bin/caddy.away /usr/bin/caddy
echo "✓ $case"

case='a fresh host'
play fresh
[ "$status" = 0 ] || fail "exit code $status"
! grep -q '"msg": "plexus_apps is no longer read' "$work/out" || fail "a message about plexus_apps"
[ "$(on fresh stat -c '%U:%G %a' /opt/stacks)" = 'plexus:plexus 750' ] || fail "/opt/stacks is not the deploy user's"
as plexus fresh sh -c 'mkdir /opt/stacks/probe && rmdir /opt/stacks/probe' || fail "the deploy user cannot write /opt/stacks"
on fresh test ! -e /etc/caddy/apps.caddy || fail "apps.caddy was written"
fragment fresh shop-staging.caddy 'http://shop.example.com {
	respond "from a fragment"
}'
on fresh systemctl reload caddy || fail "the proxy does not reload with a fragment"
[ "$(get fresh shop.example.com /)" = 'from a fragment 200' ] || fail "the fragment's route is not served"
play fresh
[ "$status" = 0 ] || fail "exit code $status, second run"
grep -q '^fresh *: ok=[0-9]* *changed=0 ' "$work/out" || fail "a second run changed something"
echo "✓ $case"

case='the one sudo rule of the deploy user'
fragment fresh shop-staging.caddy 'http://shop.example.com {
	respond "reloaded by the deploy user"
}'
as plexus fresh sudo -n /usr/bin/systemctl reload caddy || fail "the deploy user cannot reload the proxy"
[ "$(get fresh shop.example.com /)" = 'reloaded by the deploy user 200' ] || fail "the reload did not take the fragment"
[ "$(as plexus fresh sudo -n -l | grep -c '^ *(')" = 1 ] || fail "the deploy user has more than one rule: $(as plexus fresh sudo -n -l)"
denied() { ! as plexus fresh sudo -n -l "$@" >/dev/null 2>&1 || fail "the deploy user may run sudo $*"; }
denied /usr/bin/systemctl restart caddy
denied /usr/bin/systemctl reload caddy.service
denied /usr/bin/systemctl reload ssh
denied /usr/bin/systemctl reload caddy ssh
denied -u caddy /usr/bin/systemctl reload caddy
denied /bin/sh
on fresh visudo -c >/dev/null || fail "visudo -c finds an error in the host's sudo rules"
echo "✓ $case"

case="a stack's route: to its port, /healthz refused, a maintenance page while nothing answers"
# A fragment names the hostname and the loopback port, and imports the rest
# from the root configuration: the stack playbook writes no more than that.
backend fresh 20001 'shop staging'
fragment fresh shop-staging.caddy 'http://shop.example.com {
	import stack 20001
}'
fragment fresh shop-preview.caddy 'http://preview.shop.example.com {
	import stack 20002
}'
as plexus fresh sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload"
[ "$(get fresh shop.example.com /)" = 'shop staging 200' ] || fail "the route does not reach the stack: $(get fresh shop.example.com /)"
[ "$(on fresh curl -s -m 5 http://127.0.0.1:20001/healthz)" = 'shop staging' ] || fail "the stack does not answer /healthz itself"
[ "$(get fresh shop.example.com /healthz)" = ' 403' ] || fail "/healthz is not refused: $(get fresh shop.example.com /healthz)"
[[ $(get fresh preview.shop.example.com /) == *'Back in a minute'*' 503' ]] || fail "no maintenance page where nothing answers"
echo "✓ $case"

case='a proxy configuration that is invalid on disk'
# Two fragments serve one hostname; the root Caddyfile does not change.
fragment fresh shop-twice.caddy 'http://shop.example.com {
	import stack 20001
}'
# refused: the run failed with what Caddy says, and the play after the
# platform's, the lock-down, still ran on the host. Of that play the container
# runs only its facts (the test runs the platform layer alone), which show
# that the host was not dropped from it.
refused() {
  [ "$status" != 0 ] || fail "exit code 0"
  grep -q '"msg": "[^"]*ambiguous site definition: http://shop.example.com' "$work/out" || fail "the run does not say what Caddy says"
  sed -n '/^PLAY \[Lock down the platform hosts\]/,/^PLAY /p' "$work/out" | grep -q '^ok: \[fresh\]' ||
    fail "the lock-down play did not run on the host"
}
play fresh
refused
# The same where the root changes: its own validation reads the fragments too.
root=$(on fresh sha256sum /etc/caddy/Caddyfile)
play fresh -e ingress_maintenance_title=Gone
refused
[ "$(on fresh sha256sum /etc/caddy/Caddyfile)" = "$root" ] || fail "the root Caddyfile was replaced"
as plexus fresh rm /etc/caddy/stacks/shop-twice.caddy
play fresh
[ "$status" = 0 ] || fail "exit code $status once the configuration is valid again"
echo "✓ $case"

case='an invalid sudo rule or root configuration does not land'
before=$(snapshot fresh /etc/sudoers.d /etc/caddy/Caddyfile)
# failed <task>: the run failed at the task of ingress named <task>, which refused what it would have written.
failed() {
  [ "$status" != 0 ] || fail "exit code 0"
  grep -A2 "^TASK \[plexus.platform.ingress : $1" "$work/out" | grep -q 'failed to validate' || fail "'$1' did not refuse it"
}
tags=ingress play fresh -e '{"plexus_deploy_user": "ex ample"}'
failed 'Let the deploy user reload the proxy'
play fresh -e '{"ingress_trusted_proxies": ["not-a-cidr"]}'
failed 'Write the root Caddyfile'
[ "$(snapshot fresh /etc/sudoers.d /etc/caddy/Caddyfile)" = "$before" ] || fail "a sudo rule or the root Caddyfile changed"
on fresh visudo -c >/dev/null || fail "visudo -c finds an error in the host's sudo rules"
as plexus fresh sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload"
[ "$(get fresh shop.example.com /)" = 'shop staging 200' ] || fail "the route is no longer served"
echo "✓ $case"

case='a deploy root set to another path'
play fresh -e plexus_deploy_root=/srv/stacks
[ "$status" = 0 ] || fail "exit code $status"
message=$(sed -n 's/^ *"msg": "\(plexus_deploy_root is no longer read.*\)"$/\1/p' "$work/out")
[ -n "$message" ] || fail "no message that plexus_deploy_root is no longer read"
for point in '/opt/stacks on every host' 'under /srv/stacks is not seen by the stack playbook'; do
  grep -qF -- "$point" <<<"$message" || fail "the message does not say: $point"
done
on fresh test ! -e /srv/stacks || fail "/srv/stacks was created"
# The value the operations template renders.
play fresh -e plexus_deploy_root=/opt/stacks
[ "$status" = 0 ] || fail "exit code $status"
! grep -q '"msg": "plexus_deploy_root is no longer read' "$work/out" || fail "a message for /opt/stacks"
echo "✓ $case"

case='a host that carries deployments of an earlier version'
host migrated
# As the earlier platform playbook left it: the deployment's directory with its
# files, the routes rendered from the records into apps.caddy, the root
# configuration importing them, and the deployment answering on its port.
on migrated useradd --create-home --shell /bin/bash plexus
on migrated sh -c 'mkdir -p /opt/stacks/shop-production && cd /opt/stacks/shop-production &&
  printf "COMPOSE_PROJECT_NAME=shop-production\nPLEXUS_LOOPBACK_PORT=3001\nSHOP_URL=https://shop.example.com\n" >.env &&
  printf "DB_PASSWORD=secret\n" >.env.secret &&
  printf "services:\n  web:\n    image: ghcr.io/acme/shop@sha256:%064d\n" 2 >compose.yaml &&
  printf "services:\n  web:\n    image: ghcr.io/acme/shop@sha256:%064d\n" 1 >compose.yaml.prev &&
  chown -R plexus:plexus . && chmod 0750 . && chmod 0640 .env compose.yaml compose.yaml.prev && chmod 0600 .env.secret'
cat >"$work/apps.caddy" <<'EOF'
# Managed by Ansible (plexus.platform.ingress) — one route per app record on this host.
http://shop.example.com {
	encode zstd gzip
	# shop (production)

	handle {
		respond /healthz 403
		reverse_proxy 127.0.0.1:3001
	}
}
EOF
docker cp -q "$work/apps.caddy" "$run-migrated:/etc/caddy/apps.caddy"
on migrated sh -c 'printf "# Managed by Ansible (plexus.platform.ingress).\nimport apps.caddy\n" >/etc/caddy/Caddyfile && systemctl restart caddy'
backend migrated 3001 'shop production'
[ "$(get migrated shop.example.com /)" = 'shop production 200' ] || fail "the fixture's route does not answer"
# Group variables the operations template renders, and the records the earlier
# version read, with a value that differs from the .env in place and a secret:
# a run that still read them would rewrite both.
cat >>"$work/migrated.yml" <<'EOF'
      plexus_up: true
      plexus_ghcr_user: ""
      plexus_ghcr_token: ""
      plexus_apps:
        - name: shop
          environment: production
          host: shop.example.com
          loopback_port: 3001
          env: { SHOP_URL: https://www.example.com }
          secrets: { DB_PASSWORD: op://acme/shop/db }
EOF
before=$(snapshot migrated /opt/stacks/shop-production /etc/caddy/apps.caddy)
play migrated
[ "$status" = 0 ] || fail "exit code $status"
message=$(sed -n 's/^ *"msg": "\(plexus_apps is no longer read.*\)"$/\1/p' "$work/out")
[ -n "$message" ] || fail "no message that plexus_apps is no longer read"
# What the host no longer gets from the records, and what it keeps: each point
# by words that only it has.
for point in 'values, secrets, port or route reaches no host' 'rotated secret re-creates no container' \
  'new record gets no directory' 'keeps running, and keeps deploying'; do
  grep -qF -- "$point" <<<"$message" || fail "the message does not say: $point"
done
[ "$(snapshot migrated /opt/stacks/shop-production /etc/caddy/apps.caddy)" = "$before" ] || fail "a deployment's file or apps.caddy changed"
[ -z "$(on migrated cat /var/log/docker-calls 2>/dev/null)" ] || fail "docker was run: $(on migrated cat /var/log/docker-calls)"
[ "$(get migrated shop.example.com /)" = 'shop production 200' ] || fail "the deployment's route no longer answers"
on migrated systemctl reload caddy || fail "the proxy does not reload"
[ "$(get migrated shop.example.com /)" = 'shop production 200' ] || fail "the deployment's route no longer answers after a reload"
echo "✓ $case"

case='a host in migration: the old routes beside the fragments'
# A stack's environment gets a fragment while the old routes are still there.
backend migrated 20001 'shop staging'
fragment migrated shop-staging.caddy 'http://staging.shop.example.com {
	import stack 20001
}'
as plexus migrated sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload with a fragment beside the old routes"
[ "$(get migrated staging.shop.example.com /)" = 'shop staging 200' ] || fail "the fragment's route is not served"
[ "$(get migrated shop.example.com /)" = 'shop production 200' ] || fail "the old route is no longer served"
# A fragment for a hostname the old routes still serve: the proxy refuses the
# configuration and goes on serving the old route.
backend migrated 20002 'shop production, by its fragment'
fragment migrated shop-production.caddy 'http://shop.example.com {
	import stack 20002
}'
! as plexus migrated sudo -n /usr/bin/systemctl reload caddy 2>/dev/null || fail "the proxy took one hostname twice"
[ "$(get migrated shop.example.com /)" = 'shop production 200' ] || fail "the old route is no longer served after a refused reload"
# The person's step: the hostname's block out of apps.caddy; the next reload
# moves the hostname to its fragment.
on migrated sed -i '/^http:\/\/shop\.example\.com {$/,/^}$/d' /etc/caddy/apps.caddy
as plexus migrated sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload once the old route is out"
[ "$(get migrated shop.example.com /)" = 'shop production, by its fragment 200' ] || fail "the hostname did not move to its fragment"
# Once every route has its fragment, apps.caddy goes; reloads go on working,
# before and after the next run of the platform playbook.
on migrated rm /etc/caddy/apps.caddy
as plexus migrated sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload once apps.caddy is gone"
play migrated
[ "$status" = 0 ] || fail "exit code $status"
on migrated test ! -e /etc/caddy/apps.caddy || fail "apps.caddy was written"
as plexus migrated sudo -n /usr/bin/systemctl reload caddy || fail "the proxy does not reload after the platform playbook"
[ "$(get migrated shop.example.com /)" = 'shop production, by its fragment 200' ] || fail "the route is not served"
[ "$(get migrated staging.shop.example.com /)" = 'shop staging 200' ] || fail "the route is not served"
echo "✓ $case"
