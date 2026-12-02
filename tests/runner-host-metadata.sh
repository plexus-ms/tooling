#!/bin/sh
# Who on a runner host reaches the provider's metadata addresses. Not part of
# any verb: it needs a virtual machine, since containers cannot show cgroups,
# forwarding and cloud-init's own boot. Run it by hand, as root, on a machine
# booted from the stock Debian 13 cloud image after plexus.ci.playbook has
# run there, in one of two ways:
#
#   sh runner-host-metadata.sh             every sender, against a stand-in
#   sh runner-host-metadata.sh --cloud-init  whether cloud-init read its data
#                                          from 169.254.169.254 on this boot
#
# The senders: the stand-in answers at 169.254.169.254 and fe80::a9fe:a9fe
# from a network namespace reached through a route, as on a cloud machine,
# so that the host's own traffic passes the output hook and a container's or
# a build step's the forward hook. It serves a file with a token in it. Each
# sender prints READ or BLOCKED; the script fails unless every sender is
# blocked but a unit named as cloud-init's are. Needs the host's BuildKit
# service and the runner image of /etc/ci-runner/slot.env; pulls busybox into
# BuildKit's cache. It leaves the namespace and its unit plxmeta running.
#
# cloud-init on a later boot: boot the machine again without its seed disk,
# its NoCloud seed served at http://169.254.169.254/seed/ with the first
# boot's instance-id, as QEMU's user network can serve it: -netdev
# user,net=169.254.0.0/16,host=169.254.0.2,guestfwd=tcp:169.254.169.254:80-cmd:socat - TCP:<server>
# (cmd:, which forwards each connection; with a tcp: target cloud-init hung
# on its third request) and
# -smbios type=1,serial=ds=nocloud;s=http://169.254.169.254/seed/. Then run
# it with --cloud-init. It fails unless cloud-init is done, without errors,
# from that seed.
set -eu
if [ "${1:-}" = --cloud-init ]; then
  status=$(cloud-init status --long)
  printf '%s\n' "$status"
  if ! printf '%s\n' "$status" | grep -q '^status: done' ||
    ! printf '%s\n' "$status" | grep -q '^errors: \[\]' ||
    ! printf '%s\n' "$status" | grep -qF 'http://169.254.169.254/seed/'; then
    echo "✗ cloud-init did not read its data from 169.254.169.254 on this boot"
    exit 1
  fi
  echo "✓ cloud-init read its data from 169.254.169.254 on this boot"
  exit 0
fi
u4=http://169.254.169.254/secret
u6='http://[fe80::a9fe:a9fe%25plxmeta0]/secret'

if ! ip netns list | grep -q '^plxmeta'; then
  mkdir -p /var/lib/plxmeta
  echo "STAND-IN-SECRET" >/var/lib/plxmeta/secret
  ip netns add plxmeta
  ip link add plxmeta0 type veth peer name eth0 netns plxmeta
  ip addr add 169.254.0.1/16 dev plxmeta0
  ip link set plxmeta0 up
  ip netns exec plxmeta ip link set lo up
  ip netns exec plxmeta ip addr add 169.254.169.254/16 dev eth0
  ip netns exec plxmeta ip addr add fe80::a9fe:a9fe/64 dev eth0 nodad
  ip netns exec plxmeta ip link set eth0 up
  ip netns exec plxmeta ip route add default via 169.254.0.1
  systemd-run --quiet --unit plxmeta ip netns exec plxmeta python3 -m http.server 80 --bind :: --directory /var/lib/plxmeta
  sleep 2
fi

failed=0
# $1: the sender; $2: what it should get; the rest: the command, which prints what it read.
try() {
  sender=$1 want=$2
  shift 2
  if "$@" 2>/dev/null | grep -q STAND-IN-SECRET; then got=READ; else got=BLOCKED; fi
  mark=✓
  [ "$got" = "$want" ] || { mark=✗; failed=1; }
  printf '%s %-58s %s\n' "$mark" "$sender" "$got"
}

image=$(sed -n 's/^IMAGE=//p' /etc/ci-runner/slot.env)
try "root on the host, IPv4" BLOCKED curl -sS -m 5 "$u4"
try "root on the host, IPv6" BLOCKED curl -sS -m 5 -g "$u6"
try "the jobs' user on the host, IPv4" BLOCKED setpriv --reuid ci-runner --regid ci-runner --clear-groups curl -sS -m 5 "$u4"
try "the jobs' user on the host, IPv6" BLOCKED setpriv --reuid ci-runner --regid ci-runner --clear-groups curl -sS -m 5 -g "$u6"
try "a unit not of cloud-init's, as root" BLOCKED systemd-run --quiet --wait --pipe --unit "probe-$$" curl -sS -m 5 "$u4"
try "a unit named as cloud-init's are, IPv4" READ systemd-run --quiet --wait --pipe --unit "cloud-probe-$$" curl -sS -m 5 "$u4"
try "a unit named as cloud-init's are, IPv6" READ systemd-run --quiet --wait --pipe --unit "cloud-probe6-$$" curl -sS -m 5 -g "$u6"
try "a slot's container (host network, the image's user)" BLOCKED docker run --rm --network host "$image" curl -sS -m 5 "$u4"
try "a slot's container, IPv6" BLOCKED docker run --rm --network host "$image" curl -sS -m 5 -g "$u6"
try "a root container on the engine's bridge" BLOCKED docker run --rm --user 0 "$image" curl -sS -m 5 "$u4"

# A build through the host's BuildKit service, as a job's publish step reaches it.
ctx=$(mktemp -d)
printf 'FROM busybox:1.37\nADD %s /fetched\n' "$u4" >"$ctx/Dockerfile.add"
printf 'FROM busybox:1.37\nRUN wget -q -T 5 -O /fetched %s || echo none >/fetched\n' "$u4" >"$ctx/Dockerfile.run"
# shellcheck disable=SC2329 # called through try
build() {
  rm -rf "$ctx/out"
  buildctl --addr tcp://127.0.0.1:1234 build --frontend dockerfile.v0 --local context="$ctx" --local dockerfile="$ctx" \
    --opt filename="$1" --opt platform=linux/amd64 --no-cache --output type=local,dest="$ctx/out" >/dev/null 2>&1 || true
  cat "$ctx/out/fetched" 2>/dev/null
}
try "a build's ADD <url>, fetched by BuildKit" BLOCKED build Dockerfile.add
try "a build's RUN step, forwarded from BuildKit's bridge" BLOCKED build Dockerfile.run
rm -rf "$ctx"

nft list table inet ci_metadata 2>/dev/null || echo "no table inet ci_metadata"
exit "$failed"
