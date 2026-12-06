#!/bin/sh
# The port and the route of one environment, run on the host as the deploy
# user by the stack role (tasks/main.yml), where the environment has a
# hostname. Under the lock <root>/.lock, which a second run waits for, it
#   1. refuses the hostname where the route fragment of another environment
#      serves it;
#   2. takes the environment's loopback port from its .env, and where that
#      names none, the lowest port of the range that neither another
#      directory's .env nor another environment's fragment names, and that
#      nothing on the host listens on (TCP, IPv4 and IPv6, as /proc/net/tcp
#      and /proc/net/tcp6 list it, which every Linux host has);
#   3. writes the fragment <fragments>/<project>.caddy where its text changes,
#      and reloads the proxy through the deploy user's one sudo rule; where the
#      proxy refuses the reload, it puts back what was there, and says what
#      `caddy validate` says of the configuration with the new fragment, which
#      the deploy user can run (the ingress role's header).
# It prints `port=<port> route=changed|unchanged`, or why it refuses, and then
# exits 1. With `check` last it takes no lock, writes and reloads nothing, and
# prints what it would do. The fragment's shape and the reload rule are the
# ingress role's (the header of its tasks/main.yml).
#
#   route.sh <root> <fragments> <project> <hostname> <first>-<last> [check]
set -eu
root=$1 fragments=$2 project=$3 hostname=$4 first=${5%-*} last=${5#*-} check=${6:-}
fragment=$fragments/$project.caddy

if [ "$check" != check ]; then
  command -v flock >/dev/null || { echo "flock, of util-linux, is not on this host; the deploy takes its lock with it"; exit 1; }
  exec 9>>"$root/.lock"
  flock -w 300 9 || { echo "$root/.lock is held by another deploy and was not released within 300 seconds"; exit 1; }
fi

# The hostnames a fragment serves: the addresses before its first `{`, without
# a scheme or a port.
served() {
  sed -n '1{s/{.*//;s/,/ /g;p;}' "$1" | tr '[:upper:]' '[:lower:]' | tr -s ' \t' '\n' | sed 's|^[a-z]*://||;s|:[0-9]*$||'
}
for other in "$fragments"/*.caddy; do
  [ -f "$other" ] && [ "$other" != "$fragment" ] || continue
  if served "$other" | grep -qxF "$hostname"; then
    echo "$hostname is the hostname of $(basename "$other" .caddy) on this host, whose route $other serves it"
    exit 1
  fi
done

port_in() { sed -n "s/^PLEXUS_LOOPBACK_PORT=[\"']\{0,1\}\([0-9][0-9]*\).*/\1/p" "$1" 2>/dev/null | tail -1; }
port=$(port_in "$root/$project/.env")
if [ -z "$port" ]; then
  taken=" "
  for env in "$root"/*/.env; do
    [ -f "$env" ] && [ "$env" != "$root/$project/.env" ] && taken="$taken$(port_in "$env") "
  done
  for other in "$fragments"/*.caddy; do
    [ -f "$other" ] && [ "$other" != "$fragment" ] &&
      taken="$taken$(sed -n 's/^[[:space:]]*import stack \([0-9][0-9]*\).*/\1/p' "$other" | tr '\n' ' ')"
  done
  # The local port, in hex, of each socket in state 0A, LISTEN.
  for hex in $(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | sed -n 's/^ *[0-9]*: [0-9A-Fa-f]*:\([0-9A-Fa-f]*\) [0-9A-Fa-f]*:[0-9A-Fa-f]* 0A .*/\1/p'); do
    taken="$taken$((0x$hex)) "
  done
  port=$first
  while case "$taken" in *" $port "*) true ;; *) false ;; esac; do port=$((port + 1)); done
  [ "$port" -le "$last" ] || { echo "no port from $first to $last is free on this host for $project"; exit 1; }
fi

text=$(printf '%s {\n\timport stack %s\n}' "$hostname" "$port")
if [ -f "$fragment" ] && [ "$(cat "$fragment")" = "$text" ]; then
  echo "port=$port route=unchanged"
  exit 0
fi
if [ "$check" != check ]; then
  previous=$(cat "$fragment" 2>/dev/null) && had=1 || had=0
  printf '%s\n' "$text" >"$fragment.new" && mv "$fragment.new" "$fragment"
  if ! sudo -n /usr/bin/systemctl reload caddy >/dev/null 2>&1; then
    # Its error, as a line `Error: …` or a log line of level error.
    why=$(caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 |
      sed -n -e 's/^Error: //p' -e 's/.*"level":"error".*"msg":"\([^"]*\)".*/\1/p' | tail -1)
    if [ "$had" = 1 ]; then printf '%s\n' "$previous" >"$fragment.new" && mv "$fragment.new" "$fragment"; else rm -f "$fragment"; fi
    echo "the proxy refused to reload with the route of $hostname, which is as it was${why:+: caddy validate says $why}"
    exit 1
  fi
fi
echo "port=$port route=changed"
