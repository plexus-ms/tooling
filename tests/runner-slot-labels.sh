#!/usr/bin/env bash
# Fails unless a slot registers under the host's name with the one label of
# its kind (actions_runners' files/ci-runner-jit): `<host>-repo-1` with
# ci-repo, `<host>-delivery-1` with ci-delivery, and nothing besides, whatever
# else runner.env holds; a slot named for no kind registers nothing. Runs the
# script itself, its paths moved into a directory of its own, with a
# throwaway key for the App, curl replaced by a stub that answers as the
# forge does and keeps the body of each registration, systemctl by one that
# reports a first start, and /proc/uptime by a file of the directory.
set -euo pipefail
cd "$(dirname "$0")/.."

jit=ansible/ci/roles/actions_runners/files/ci-runner-jit
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/etc" "$dir/run" "$dir/bin"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" -e "s|/run/ci-runner|$dir/run|g" -e 's/sleep [0-9]*/true/' \
  -e "s|/usr/local/lib/ci-runner/forge|$dir/forge|" -e "s|/proc/uptime|$dir/uptime|" "$jit" >"$dir/ci-runner-jit"
sed -e "s|/etc/ci-runner/|$dir/etc/|g" "$(dirname "$jit")/ci-runner-forge" >"$dir/forge"
openssl genrsa -out "$dir/etc/app.pem" 2048 2>/dev/null
printf 'APP_CLIENT_ID=client\n' >"$dir/etc/app.env"
printf "SCOPE=org\nREPO=\nORG=acme\nGROUP='Default'\nHOST=runner-a\nEXTRA_LABELS=other\n" >"$dir/etc/runner.env"
echo '100.00 200.00' >"$dir/uptime"
printf '#!/usr/bin/env bash\necho 0\n' >"$dir/bin/systemctl"
chmod +x "$dir/bin/systemctl"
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
# A host without the App's key says so and waits, as any other failure of
# minting does, rather than failing without a word and restarting at once.
mv "$dir/etc/app.pem" "$dir/etc/app.pem.away"
if out=$(PATH="$dir/bin:$PATH" bash "$dir/ci-runner-jit" repo-1 2>&1); then
  echo "✗ a slot without the App's key registers" >&2
  failed=1
elif ! grep -q 'minting the config of runner-a-repo-1 failed' <<<"$out"; then
  echo "✗ a slot without the App's key fails without saying so:" >&2
  printf '%s\n' "$out" >&2
  failed=1
fi
mv "$dir/etc/app.pem.away" "$dir/etc/app.pem"
exit "$failed"
