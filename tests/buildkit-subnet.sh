#!/usr/bin/env bash
# Fails unless the guard of the BuildKit service's bridge (actions_runners' files/ci-buildkit-subnet) names every network and gateway of a host that the bridge's subnet would take.
# It also fails unless the guard leaves buildkit0 itself out, tells a bridge with another subnet apart, and passes the role's default on a guest of the infrastructure approach (10.10.0.0/24, haproxy's default).
# It runs the script itself, with `ip` replaced by a stub that prints a host's addresses and routes as `ip -j -4` does.
set -euo pipefail
cd "$(dirname "$0")/.."

role=ansible/ci/roles/actions_runners
default=$(sed -n 's/^actions_runners_buildkit_subnet: *"\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$role/defaults/main.yml")
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf '#!/bin/sh\ncase "$*" in\n  *addr*) cat "$HOST/addr.json" ;;\n  *route*) cat "$HOST/route.json" ;;\nesac\n' >"$dir/ip"
chmod +x "$dir/ip"
failed=0

# host <name> <addr.json> <route.json>
host() {
  mkdir "$dir/$1"
  printf '%s\n' "$2" >"$dir/$1/addr.json"
  printf '%s\n' "$3" >"$dir/$1/route.json"
}
# expect <host> <subnet> <status> <output>
expect() {
  local out status=0
  out=$(HOST="$dir/$1" PATH="$dir:$PATH" python3 "$role/files/ci-buildkit-subnet" "$2" 2>/dev/null) || status=$?
  if [ "$status" != "$3" ] || [ "$out" != "$4" ]; then
    printf '✗ host %s, subnet %s: expected status %s and\n  %s\ngot status %s and\n  %s\n' "$1" "$2" "$3" "$4" "$status" "$out" >&2
    failed=1
  fi
}

lo='{"ifname":"lo","addr_info":[{"local":"127.0.0.1","prefixlen":8}]}'
docker0='{"ifname":"docker0","addr_info":[{"local":"172.17.0.1","prefixlen":16}]}'
local_routes='{"type":"local","dst":"127.0.0.1","dev":"lo","table":"local"},{"type":"local","dst":"10.10.0.11","dev":"eth0","table":"local"}'

# A guest of the infrastructure approach, as the host the default took off its network.
host guest \
  "[$lo,{\"ifname\":\"eth0\",\"addr_info\":[{\"local\":\"10.10.0.11\",\"prefixlen\":24}]},$docker0]" \
  "[{\"dst\":\"default\",\"gateway\":\"10.10.0.1\",\"dev\":\"eth0\"},{\"dst\":\"10.10.0.0/24\",\"dev\":\"eth0\"},{\"dst\":\"172.17.0.0/16\",\"dev\":\"docker0\"},$local_routes]"
expect guest 10.10.0.0/16 0 '{"overlaps": ["10.10.0.0/24 (address 10.10.0.11/24 on eth0)", "gateway 10.10.0.1 (the default route)"], "stale": false}'
expect guest 10.10.0.0/30 0 '{"overlaps": ["10.10.0.0/24 (address 10.10.0.11/24 on eth0)", "gateway 10.10.0.1 (the default route)"], "stale": false}'
expect guest 172.16.0.0/12 0 '{"overlaps": ["172.17.0.0/16 (address 172.17.0.1/16 on docker0)"], "stale": false}'
expect guest "$default" 0 '{"overlaps": [], "stale": false}'
expect guest '' 2 ''
expect guest 10.10.0.1/16 2 ''
expect guest 10.119.0.0/31 2 ''
expect guest 10.119.0.0/32 2 ''

# Routes as `ip -j` prints them: a /32 as a bare address, a gateway of another family as `via`,
# a route through two gateways of which one is on buildkit0.
host routes \
  "[$lo,{\"ifname\":\"eth0\",\"addr_info\":[{\"local\":\"203.0.113.10\",\"prefixlen\":24}]}]" \
  '[{"dst":"default","gateway":"203.0.113.1","dev":"eth0"},{"dst":"10.119.0.5","dev":"eth0","scope":"link"},{"dst":"198.51.100.0/24","via":{"family":"inet6","host":"2001:db8::1"},"dev":"eth0"},{"dst":"192.0.2.0/24","nexthops":[{"gateway":"10.119.0.1","dev":"buildkit0"},{"gateway":"10.119.0.9","dev":"eth0"}]}]'
expect routes 10.119.0.0/24 0 '{"overlaps": ["10.119.0.5/32 (route on eth0)", "gateway 10.119.0.9 (the route to 192.0.2.0/24)"], "stale": false}'
expect routes 198.51.100.0/24 0 '{"overlaps": ["198.51.100.0/24 (route on eth0)"], "stale": false}'

# `ip` printing an empty list, and nothing.
host none '[]' '[]'
expect none "$default" 0 '{"overlaps": [], "stale": false}'
host silent '' ''
expect silent "$default" 0 '{"overlaps": [], "stale": false}'

# A second run on the role's default: its own bridge is there, and nothing else.
host again \
  "[$lo,{\"ifname\":\"eth0\",\"addr_info\":[{\"local\":\"10.10.0.11\",\"prefixlen\":24}]},{\"ifname\":\"buildkit0\",\"addr_info\":[{\"local\":\"${default%.0/*}.1\",\"prefixlen\":${default#*/}}]}]" \
  "[{\"dst\":\"default\",\"gateway\":\"10.10.0.1\",\"dev\":\"eth0\"},{\"dst\":\"10.10.0.0/24\",\"dev\":\"eth0\"},{\"dst\":\"$default\",\"dev\":\"buildkit0\"}]"
expect again "$default" 0 '{"overlaps": [], "stale": false}'

# A gateway outside every network of the host (an address /32, the gateway on-link),
# a route in a table of an overlay's own, a route through two gateways.
host onlink \
  "[$lo,{\"ifname\":\"eth0\",\"addr_info\":[{\"local\":\"203.0.113.10\",\"prefixlen\":32}]}]" \
  '[{"dst":"default","gateway":"198.51.100.1","dev":"eth0","flags":["onlink"]},{"dst":"192.0.2.128/25","dev":"wt0","table":"7120"},{"dst":"192.0.2.64/26","nexthops":[{"gateway":"203.0.113.1","dev":"eth0"},{"gateway":"198.51.100.2","dev":"eth0"}]}]'
expect onlink 198.51.100.0/24 0 '{"overlaps": ["gateway 198.51.100.1 (the default route)", "gateway 198.51.100.2 (the route to 192.0.2.64/26)"], "stale": false}'
expect onlink 192.0.2.0/24 0 '{"overlaps": ["192.0.2.128/25 (route on wt0 in table 7120)", "192.0.2.64/26 (route on eth0)"], "stale": false}'
expect onlink 203.0.113.0/24 0 '{"overlaps": ["203.0.113.10/32 (address 203.0.113.10/32 on eth0)", "gateway 203.0.113.1 (the route to 192.0.2.64/26)"], "stale": false}'

# The bridge itself is never an overlap; it is stale when its subnet is another.
host bridge \
  "[$lo,{\"ifname\":\"eth0\",\"addr_info\":[{\"local\":\"203.0.113.10\",\"prefixlen\":24}]},{\"ifname\":\"buildkit0\",\"addr_info\":[{\"local\":\"192.0.2.1\",\"prefixlen\":24}]}]" \
  '[{"dst":"default","gateway":"203.0.113.1","dev":"eth0"},{"dst":"203.0.113.0/24","dev":"eth0"},{"dst":"192.0.2.0/24","dev":"buildkit0"}]'
expect bridge 192.0.2.0/24 0 '{"overlaps": [], "stale": false}'
expect bridge 192.0.2.0/25 0 '{"overlaps": [], "stale": true}'
expect bridge 198.51.100.0/24 0 '{"overlaps": [], "stale": true}'
host twice \
  "[$lo,{\"ifname\":\"buildkit0\",\"addr_info\":[{\"local\":\"192.0.2.1\",\"prefixlen\":24},{\"local\":\"198.51.100.1\",\"prefixlen\":24}]}]" \
  '[]'
expect twice 192.0.2.0/24 0 '{"overlaps": [], "stale": true}'
exit "$failed"
