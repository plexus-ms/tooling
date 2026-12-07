#!/usr/bin/env bash
# The backup script of plexus.platform.backup (roles/backup/files/plexus-backup)
# against stand-ins for docker, restic and zstd on the PATH: which containers
# it backs up, what it does when a step of one fails, and that one service's
# failure does not stop the next. No daemon, no repository, no network.
#
# The stand-ins read a scratch directory:
#   containers            one container id per line, what `docker ps` prints
#   <id>.labels           `<label>=<value>` lines, what `docker inspect` reads
#   <id>.dump             what the container's dump prints; without it the dump fails
#   repos/<project>       exists once the repository does (`restic init` makes it)
#   fail-backup, fail-forget   make that restic command fail
#   restic.log            one line per restic call: `<project> <command>`
# A dump that holds the word BROKEN is one the read-back refuses.
#
# Run by `mise test` (its task test-ansible).
set -euo pipefail
cd "$(dirname "$0")/.."
script=$PWD/ansible/platform/roles/backup/files/plexus-backup

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

cat >"$work/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  ps) cat "$WORK/containers" ;;
  inspect) # inspect --format '{{ index .Config.Labels "<label>" }}' <id>
    label=${3#*\"} label=${label%\"*}
    sed -n "s/^$label=//p" "$WORK/$4.labels"
    ;;
  exec)
    if [ "$2" = -i ]; then
      ! grep -q BROKEN
    else
      cat "$WORK/$2.dump"
    fi
    ;;
esac
EOF

cat >"$work/bin/restic" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
project=${RESTIC_REPOSITORY##*/}
echo "$project $1" >>"$WORK/restic.log"
case "$1" in
  cat) [ -e "$WORK/repos/$project" ] || exit 10 ;;
  init) touch "$WORK/repos/$project" ;;
  backup) [ ! -e "$WORK/fail-backup" ] ;;
  forget) [ ! -e "$WORK/fail-forget" ] ;;
esac
EOF

# zstd --quiet --force --rm <file> -o <copy>
cat >"$work/bin/zstd" <<'EOF'
#!/usr/bin/env bash
mv "$4" "$6"
EOF
chmod +x "$work/bin/"*

failures=0
fail() {
  echo "✗ backup-script: $case_name: $1" >&2
  failures=1
}

# container <id> <project> <service> <type> [dump text]: without the text the dump fails.
container() {
  echo "$1" >>"$work/containers"
  printf 'plexus.backup=%s\ncom.docker.compose.project=%s\ncom.docker.compose.service=%s\n' "$4" "$2" "$3" >"$work/$1.labels"
  if [ $# -ge 5 ]; then echo "$5" >"$work/$1.dump"; fi
}

# Starts a case from nothing and names it.
begin() {
  case_name=$1
  rm -rf "$work/containers" "$work"/*.labels "$work"/*.dump "$work/repos" "$work/local" \
    "$work/fail-backup" "$work/fail-forget" "$work/restic.log" "$work/out"
  mkdir "$work/repos"
  : >"$work/containers"
  : >"$work/restic.log"
}

# Runs the script; its exit status is in $status, its output in $work/out.
run() {
  status=0
  WORK=$work PATH=$work/bin:$PATH BACKUP_REPOSITORY=s3:https://example.invalid/bucket BACKUP_KEEP='--keep-daily 7' \
    BACKUP_LOCAL_ROOT=$work/local BACKUP_LOCAL_DAYS=7 bash "$script" >"$work/out" 2>&1 || status=$?
}

expect_status() { [ "$status" -eq "$1" ] || fail "exit status $status, expected $1: $(cat "$work/out")"; }
expect_out() { grep -qF -- "$1" "$work/out" || fail "output lacks \"$1\": $(cat "$work/out")"; }
expect_calls() { # <project> <the restic commands, in order>
  local calls
  calls=$(sed -n "s/^$1 //p" "$work/restic.log" | tr '\n' ' ' | sed 's/ $//')
  [ "$calls" = "$2" ] || fail "restic for $1 ran \"$calls\", expected \"$2\""
}
copies() { find "$work/local/$1" -name "$2-*.dump.zst" 2>/dev/null | wc -l | tr -d ' '; }
expect_copies() { [ "$(copies "$1" "$2")" -eq "$3" ] || fail "$(copies "$1" "$2") local copies of $1/$2, expected $3"; }

begin "no labelled container"
run
expect_status 0
[ ! -s "$work/restic.log" ] || fail "restic ran"

begin "two services, one repository new"
container a shop-production db postgres "dump of a"
container b shop-staging db postgres "dump of b"
touch "$work/repos/shop-staging"
run
expect_status 0
expect_out "✓ shop-production/db"
expect_out "✓ shop-staging/db"
expect_calls shop-production "cat init unlock backup forget"
expect_calls shop-staging "cat unlock backup forget"
expect_copies shop-production db 1
expect_copies shop-staging db 1
[ ! -e "$work/local/shop-production/db.dump" ] || fail "the uncompressed dump is left beside its copy"

begin "a type without a handler, and the next service still backed up"
container a shop-production cache redis "dump of a"
container b shop-production db postgres "dump of b"
run
expect_status 1
expect_out "✗ shop-production/cache: no handler for plexus.backup=redis"
expect_out "✓ shop-production/db"
expect_copies shop-production cache 0

begin "a container outside compose"
container a "" "" postgres "dump of a"
run
expect_status 1
expect_out "✗ container a is not a compose service"

begin "a dump that fails"
container a shop-production db postgres
run
expect_status 1
expect_calls shop-production ""
expect_copies shop-production db 0
[ ! -e "$work/local/shop-production/db.dump.partial" ] || fail "the partial dump is left"

begin "a dump that cannot be read back"
container a shop-production db postgres "BROKEN"
run
expect_status 1
expect_calls shop-production ""
expect_copies shop-production db 0

begin "a repository that takes no backup"
container a shop-production db postgres "dump of a"
touch "$work/repos/shop-production" "$work/fail-backup"
run
expect_status 1
expect_out "✗ shop-production/db: dumped to $work/local/shop-production, but not backed up to the repository"
expect_calls shop-production "cat unlock backup"
expect_copies shop-production db 1

begin "a retention that fails"
container a shop-production db postgres "dump of a"
touch "$work/repos/shop-production" "$work/fail-forget"
run
expect_status 1
expect_out "✗ shop-production/db: backed up to the repository, but its retention did not run"
expect_copies shop-production db 1

if [ "$failures" -eq 0 ]; then echo "✓ backup-script"; fi
exit "$failures"
