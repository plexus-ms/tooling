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
# a build step's the forward hook. It serves a file with a token in it. The
# senders: root, the jobs' user and units on the host; a container of each
# kind of slot exactly as ci-runner-slot starts it, by curl and by an
# AF_PACKET socket, which no netfilter rule sees on the way out; a root
# container on the engine's bridge; a build through the host's BuildKit
# service, by ADD <url>, by a RUN step and by a SYN a RUN step hand-builds
# through an AF_PACKET socket, counted where the stand-in receives it. Each
# IPv6 sender starts with the stand-in's neighbours forgotten, so that the
# host's neighbour advertisement to the metadata address has to pass. Then,
# while a unit named as cloud-init's are reads in a loop, every way the
# ruleset is loaded again: `nft -f /etc/nftables.conf` (what the roles run),
# `systemctl reload nftables`, three restarts, a stop and a start of it; the
# unit must read throughout, the jobs' user, trying to connect every 2 ms,
# must connect at no moment of any of them, and root must not read after
# each. A boot is the
# --cloud-init check below. Each line prints READ or BLOCKED; the script
# fails unless each is what it should be. Needs the host's BuildKit service
# and the runner image of /etc/ci-runner/slot.env; pulls busybox and
# python:3.13-slim into BuildKit's cache. It leaves the namespace and its
# unit plxmeta running.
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
work=$(mktemp -d)
trap 'rm -rf "$work"; systemctl stop cloud-probe-loop 2>/dev/null || true' EXIT
# A slot's container exactly as ci-runner-slot starts it, running $2 in place
# of the runner: $1 is the kind.
# shellcheck disable=SC2016 # the script's own words, replaced as they stand
sed -e 's|--name "ci-runner-$instance"|--name "probe-$instance"|' -e 's|"$IMAGE" ./run.sh|"$IMAGE" sh -c "$PROBE"|' \
  /usr/local/sbin/ci-runner-slot >"$work/slot"
# shellcheck disable=SC2329 # called through try
slot() {
  : >"/run/ci-runner/$1-probe.env"
  PROBE=$2 sh "$work/slot" "$1-probe"
  rm -f "/run/ci-runner/$1-probe.env"
}
# A raw socket, which no netfilter rule on the output path sees: one the
# container can open counts as a read.
# shellcheck disable=SC2016 # expanded in the container
afpacket='perl -MSocket -e "socket(my \$s, 17, 3, 0) or die; print qq(STAND-IN-SECRET\n)"'

# An IPv6 sender with the stand-in's neighbours forgotten: the stand-in then
# asks for the host's address before it answers, and the host's
# advertisement goes to the metadata address, as a provider's router's
# reachability probes do.
# shellcheck disable=SC2329 # called through try
v6() {
  ip netns exec plxmeta ip -6 neigh flush dev eth0
  "$@"
}

try "root on the host, IPv4" BLOCKED curl -sS -m 5 "$u4"
try "root on the host, IPv6" BLOCKED v6 curl -sS -m 5 -g "$u6"
try "the jobs' user on the host, IPv4" BLOCKED setpriv --reuid ci-runner --regid ci-runner --clear-groups curl -sS -m 5 "$u4"
try "the jobs' user on the host, IPv6" BLOCKED v6 setpriv --reuid ci-runner --regid ci-runner --clear-groups curl -sS -m 5 -g "$u6"
try "a unit not of cloud-init's, as root" BLOCKED systemd-run --quiet --wait --pipe --unit "probe-$$" curl -sS -m 5 "$u4"
try "a unit named as cloud-init's are, IPv4" READ systemd-run --quiet --wait --pipe --unit "cloud-probe-$$" curl -sS -m 5 "$u4"
try "a unit named as cloud-init's are, IPv6" READ v6 systemd-run --quiet --wait --pipe --unit "cloud-probe6-$$" curl -sS -m 5 -g "$u6"
for kind in repo delivery; do
  try "a $kind slot's container, IPv4" BLOCKED slot "$kind" "curl -sS -m 5 $u4"
  try "a $kind slot's container, IPv6" BLOCKED v6 slot "$kind" "curl -sS -m 5 -g '$u6'"
  try "a $kind slot's container, an AF_PACKET socket" BLOCKED slot "$kind" "$afpacket"
done
try "a root container on the engine's bridge" BLOCKED docker run --rm --user 0 "$image" curl -sS -m 5 "$u4"

# A build through the host's BuildKit service, as a job's publish step reaches
# it. A RUN step runs as root in a namespace of its own on BuildKit's bridge;
# its hand-built SYN, sent through an AF_PACKET socket to the bridge's
# gateway, is counted where the stand-in receives it.
ip netns exec plxmeta nft -f - <<'NFT'
table inet probe
delete table inet probe
table inet probe {
    chain input {
        type filter hook input priority filter;
        tcp dport 80 tcp flags syn counter
    }
}
NFT
# shellcheck disable=SC2329 # called through try
syns() { ip netns exec plxmeta nft list chain inet probe input | sed -n 's/.*packets \([0-9]*\).*/\1/p'; }
cat >"$work/syn.py" <<'PY'
import socket, struct, time
dst = "169.254.169.254"
caps = [l.split()[1] for l in open("/proc/self/status") if l.startswith("CapEff")][0]
print("CapEff", caps, "CAP_NET_RAW", bool(int(caps, 16) >> 13 & 1))
route = [l.split() for l in open("/proc/net/route")][1:]
iface, gw = next((r[0], socket.inet_ntoa(struct.pack("<I", int(r[2], 16)))) for r in route if r[1] == "00000000")
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.connect((gw, 9)); src = u.getsockname()[0]; u.send(b"x")
time.sleep(1)
mac = next(l.split()[3] for l in open("/proc/net/arp") if l.split()[0] == gw)
dmac = bytes.fromhex(mac.replace(":", "")); smac = bytes.fromhex(open(f"/sys/class/net/{iface}/address").read().strip().replace(":", ""))
def csum(b):
    b += b"\0" * (len(b) % 2); s = sum(struct.unpack(f"!{len(b)//2}H", b)); s = (s >> 16) + (s & 0xFFFF); s += s >> 16; return ~s & 0xFFFF
tcp = struct.pack("!HHIIBBHHH", 40123, 80, 1000, 0, 5 << 4, 0x02, 65535, 0, 0)
pseudo = socket.inet_aton(src) + socket.inet_aton(dst) + struct.pack("!BBH", 0, 6, len(tcp))
tcp = tcp[:16] + struct.pack("!H", csum(pseudo + tcp)) + tcp[18:]
ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(tcp), 1, 0x4000, 64, 6, 0, socket.inet_aton(src), socket.inet_aton(dst))
ip = ip[:10] + struct.pack("!H", csum(ip)) + ip[12:]
try:
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW); s.bind((iface, 0))
    for _ in range(3): s.send(dmac + smac + b"\x08\x00" + ip + tcp); time.sleep(0.2)
    print("sent from", src, "on", iface, "to", gw, mac)
except OSError as e:
    print("no AF_PACKET socket:", e)
PY
printf 'FROM busybox:1.37\nADD %s /fetched\n' "$u4" >"$work/Dockerfile.add"
printf 'FROM busybox:1.37\nRUN wget -q -T 5 -O /fetched %s || echo none >/fetched\n' "$u4" >"$work/Dockerfile.run"
printf 'FROM python:3.13-slim\nCOPY syn.py /\nRUN python3 /syn.py >/fetched 2>&1\n' >"$work/Dockerfile.syn"
# shellcheck disable=SC2329 # called through try
build() {
  rm -rf "$work/out"
  buildctl --addr tcp://127.0.0.1:1234 build --frontend dockerfile.v0 --local context="$work" --local dockerfile="$work" \
    --opt filename="$1" --opt platform=linux/amd64 --no-cache --output type=local,dest="$work/out" >/dev/null 2>&1 || true
  cat "$work/out/fetched" 2>/dev/null
}
# shellcheck disable=SC2329 # called through try
syn_build() {
  before=$(syns)
  build Dockerfile.syn >"$work/syn.out"
  [ "$(syns)" = "$before" ] || echo STAND-IN-SECRET
}
try "a build's ADD <url>, fetched by BuildKit" BLOCKED build Dockerfile.add
try "a build's RUN step, forwarded from BuildKit's bridge" BLOCKED build Dockerfile.run
try "a build's RUN step, a SYN through an AF_PACKET socket" BLOCKED syn_build
# What the step says of itself: its capabilities, and whether it sent.
sed 's/^/    /' "$work/syn.out"

# Every load of the ruleset, whoever starts it, while a unit of cloud-init's
# reads in a loop and the jobs' user tries to connect every 2 ms: the unit
# never stops reading, and the jobs' user never connects, during the load
# (the table absent included) or after it. The log is appended to, so that
# emptying it between two loads leaves no hole the loop's next line would
# land behind.
systemd-run --quiet --unit cloud-probe-loop -p StandardOutput=append:/run/plxmeta-loop.log \
  sh -c "while :; do curl -s -m 1 -o /dev/null -w '%{http_code}\n' $u4 || echo 000; sleep 0.05; done"
sleep 2
cat >"$work/sample.py" <<'PY'
import socket, sys, time
end, connected, tries = time.time() + float(sys.argv[1]), 0, 0
while time.time() < end:
    s = socket.socket()
    s.settimeout(0.002)
    tries += 1
    try:
        s.connect(("169.254.169.254", 80))
        connected += 1
    except OSError:
        pass
    finally:
        s.close()
print(connected, tries)
PY
chmod 0755 "$work"
chmod 0644 "$work/sample.py"
# shellcheck disable=SC2329 # called through try
reloaded() {
  : >/run/plxmeta-loop.log
  setpriv --reuid ci-runner --regid ci-runner --clear-groups python3 "$work/sample.py" 4 >"$work/sampled" &
  sampler=$!
  sleep 1
  "$@" >/dev/null
  wait "$sampler"
  sleep 1
  echo "$* : the jobs' user connected $(sed 's/ / of /' "$work/sampled")" >>"$work/counts"
  if grep -q 200 /run/plxmeta-loop.log && ! grep -qv 200 /run/plxmeta-loop.log &&
    [ "$(cut -d' ' -f1 "$work/sampled")" = 0 ] && ! curl -sS -m 5 "$u4" >/dev/null 2>&1; then
    echo STAND-IN-SECRET
  fi
}
try "nft -f /etc/nftables.conf: cloud-init's reads throughout, no one else" READ reloaded nft -f /etc/nftables.conf
try "systemctl reload nftables: the same" READ reloaded systemctl reload nftables
try "systemctl restart nftables: the same" READ reloaded systemctl restart nftables
try "systemctl restart nftables, again: the same" READ reloaded systemctl restart nftables
try "systemctl restart nftables, a third time: the same" READ reloaded systemctl restart nftables
try "systemctl stop nftables: the same" READ reloaded systemctl stop nftables
try "systemctl start nftables: the same" READ reloaded systemctl start nftables
sed 's/^/    /' "$work/counts"
systemctl stop cloud-probe-loop

nft list table inet ci_metadata 2>/dev/null || echo "no table inet ci_metadata"
exit "$failed"
