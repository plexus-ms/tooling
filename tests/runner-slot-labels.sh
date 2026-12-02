#!/usr/bin/env bash
# Fails unless a slot registers under the host's name with the one label of
# its kind (actions_runners' files/ci-runner-jit): `<host>-repo-1` with
# ci-repo, `<host>-delivery-1` with ci-delivery, and nothing besides, whatever
# else runner.env holds; a slot named for no kind registers nothing. Runs the
# script itself, its paths moved into a directory of its own, with a
# throwaway key for the App and curl replaced by a stub that answers as the
# forge does and keeps the body of each registration.
set -euo pipefail
cd "$(dirname "$0")/.."

jit=ansible/ci/roles/actions_runners/files/ci-runner-jit
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/etc" "$dir/run" "$dir/bin"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" -e "s|/run/ci-runner|$dir/run|g" -e 's/sleep [0-9]*/true/' \
  -e "s|/usr/local/lib/ci-runner/forge|$dir/forge|" "$jit" >"$dir/ci-runner-jit"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" "$(dirname "$jit")/ci-runner-forge" >"$dir/forge"
openssl genrsa -out "$dir/etc/app.pem" 2048 2>/dev/null
printf 'APP_CLIENT_ID=client\n' >"$dir/etc/app.env"
printf "SCOPE=org\nREPO=\nORG=acme\nGROUP='Default'\nHOST=runner-a\nEXTRA_LABELS=other\n" >"$dir/etc/runner.env"
cat >"$dir/bin/curl" <<EOF
#!/usr/bin/env bash
body= url= write=
while [ \$# -gt 0 ]; do
  case \$1 in
    -d) body=\$2; shift ;;
    -w) write=\$2; shift ;;
    -H | -X | --retry | --max-time) shift ;;
    https://*) url=\$1 ;;
  esac
  shift
done
case \$url in
  */installation) echo '{"id": 1}' ;;
  */access_tokens) echo '{"token": "t"}' ;;
  */runner-groups*) echo '{"runner_groups": [{"id": 1, "name": "Default"}]}' ;;
  */generate-jitconfig)
    printf '%s\n' "\$body" >>"$dir/registrations"
    printf '{"encoded_jit_config": "e30="}'
    [ -z "\$write" ] || printf '\n201' ;;
  */actions/runners\?*) echo '{"runners": []}' ;;
  *) echo "curl stub: no answer for \$url" >&2; exit 22 ;;
esac
EOF
chmod +x "$dir/bin/curl"

failed=0
for slot in repo-1 delivery-1; do
  : >"$dir/registrations"
  if ! out=$(PATH="$dir/bin:$PATH" bash "$dir/ci-runner-jit" "$slot" 2>&1); then
    echo "✗ $slot did not register:" >&2
    printf '%s\n' "$out" >&2
    failed=1
    continue
  fi
  got=$(jq -c '{name, labels}' "$dir/registrations")
  want=$(jq -nc --arg n "runner-a-$slot" --arg l "ci-${slot%-*}" '{name: $n, labels: [$l]}')
  if [ "$got" != "$want" ]; then
    echo "✗ $slot registered as $got, not $want" >&2
    failed=1
  fi
done

for slot in small-1 medium-1 large-1 other-1; do
  : >"$dir/registrations"
  if PATH="$dir/bin:$PATH" bash "$dir/ci-runner-jit" "$slot" >/dev/null 2>&1 || [ -s "$dir/registrations" ]; then
    echo "✗ a slot named $slot registers" >&2
    failed=1
  fi
done
exit "$failed"
