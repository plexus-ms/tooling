#!/usr/bin/env bash
# The three phases of the step turbo-cache (action.yml beside this file) that
# are its own, around the vault's read and the server's starts, which are
# actions of their own:
#
#   plan      Which bucket and vault item the cache (CACHE, `shared` or
#             `trusted`) names for the owner (OWNER), and whether the job can
#             read the vault (VAULT): through the runner's Connect server
#             (OP_CONNECT_HOST and OP_CONNECT_TOKEN, as a slot of a runner host
#             has them) or with the service account (SERVICE_ACCOUNT, `true`
#             when the caller passed its token). For the server: a port nothing
#             listens on, and a token minted for this job, masked in the log,
#             without which another job on the host could read and write the
#             bucket through the server. Outputs: read, connect, vault, item,
#             bucket, port, token.
#   check     Whether the server that answers on PORT, after a start of the server (SERVER, the outcome of that start), is this job's.
#             The slots of a runner host share its loopback, so two jobs that plan at the same instant can pick one port.
#             Only one server binds it, and the other job's start still reports success, as the action's own health check is answered by the server that did.
#             The server is this job's when it takes the job's token (TOKEN) and refuses a token just minted, since only this job holds its token.
#             Where a server not of this job answers, check picks another port, and the step starts the server again there; a start that failed is left to announce.
#             Where no port is free, it keeps PORT and says so, and announce finds the server not this job's.
#             Outputs: port, the port to use; retry, `true` when it is a new one.
#   announce  Tells turbow (repo-turbo) where the server is, through the job's
#             environment: PLX_TURBO_SHARED or PLX_TURBO_TRUSTED with the
#             server's address and PLX_TURBO_<CACHE>_TOKEN with the job's token
#             when the keys were read (KEYS, the outcome of the read: `success`)
#             and the server on PORT is this job's, as check tells it; else the
#             variable is `none`, and the step says why the job runs without
#             that remote cache, in one line of the log and in one warning on
#             the run: no vault to read (`skipped`), an item it could not read
#             (`failure`, the step above says why), no server of this job's
#             on PORT, or no PORT, as no port was free.
#             In these four the job runs on.
#
# The port is one nothing listens on, from 8585 to 8684, the search starting at a random one of them, so that jobs which plan at the same instant seldom pick the same port.
# Where they do, check finds it.
# Where all of them listen, plan's port is empty, the step starts no server, and announce says that no port was free.
# The server cannot be asked for any free port instead (PORT=0): the action health-checks the port it was given.
#
# Run by hand, a phase needs only GITHUB_OUTPUT and GITHUB_ENV to name files.
set -euo pipefail

case ${CACHE:-} in
  shared) item=bucket-turbo suffix='' var=PLX_TURBO_SHARED ;;
  trusted) item=bucket-turbo-trusted suffix=-trusted var=PLX_TURBO_TRUSTED ;;
  *)
    echo "::error::The cache is shared or trusted, not '${CACHE:-}'."
    exit 1
    ;;
esac

FIRST=8585 PORTS=100

# A port from FIRST on that nothing listens on, the search starting at a random one; nothing where all are taken.
pick() {
  local start=$((0x$(openssl rand -hex 2) % PORTS)) n port
  for ((n = 0; n < PORTS; n++)); do
    port=$((FIRST + (start + n) % PORTS))
    if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      echo "$port"
      return
    fi
  done
}

# The HTTP status the server on 127.0.0.1:$1 answers Turbo's status request with the token $2; nothing where none answers.
status() (
  exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 0
  printf 'GET /v8/artifacts/status HTTP/1.0\r\nHost: 127.0.0.1:%s\r\nAuthorization: Bearer %s\r\n\r\n' "$1" "$2" >&3
  read -r -t 5 _ code _ <&3 || true
  echo "${code:-}"
) 2>/dev/null

# Whether the server on 127.0.0.1:$1 is the one holding the token $2: it takes it and refuses another.
ours() {
  [ -n "${1:-}" ] && [ "$(status "$1" "$2")" = 200 ] && [ "$(status "$1" "$(openssl rand -hex 32)")" = 401 ]
}

case ${1:-} in
  plan)
    connect=false
    if [ -n "${OP_CONNECT_HOST:-}" ] && [ -n "${OP_CONNECT_TOKEN:-}" ]; then connect=true; fi
    read=$connect
    if [ "${SERVICE_ACCOUNT:-false}" = true ]; then read=true; fi
    port=$(pick)
    token=$(openssl rand -hex 32)
    echo "::add-mask::$token"
    {
      echo "read=$read"
      echo "connect=$connect"
      echo "vault=$VAULT"
      echo "item=$item"
      echo "bucket=$OWNER-ci-turbo$suffix"
      echo "port=$port"
      echo "token=$token"
    } >>"$GITHUB_OUTPUT"
    ;;
  check)
    if ours "${PORT:-}" "${TOKEN:-}" || [ "${SERVER:-}" != success ]; then
      echo "port=${PORT:-}" >>"$GITHUB_OUTPUT"
      exit 0
    fi
    next=$(pick)
    if [ -z "$next" ]; then
      echo "port=$PORT" >>"$GITHUB_OUTPUT"
      echo "A server not of this job answers on 127.0.0.1:$PORT, and there is no free port in $FIRST–$((FIRST + PORTS - 1)) to start this job's server again."
      exit 0
    fi
    {
      echo "port=$next"
      echo "retry=true"
    } >>"$GITHUB_OUTPUT"
    echo "A server not of this job answers on 127.0.0.1:$PORT; this job starts its server again on 127.0.0.1:$next."
    ;;
  announce)
    if [ "${KEYS:-}" = success ] && ours "${PORT:-}" "${TOKEN:-}"; then
      {
        echo "$var=http://127.0.0.1:${PORT:?}"
        echo "${var}_TOKEN=${TOKEN:?}"
      } >>"$GITHUB_ENV"
      echo "The $CACHE remote cache: a server on 127.0.0.1:$PORT."
      exit 0
    fi
    case ${KEYS:-}:${PORT:-} in
      skipped:*) cause="This job has no vault to read the item $item from." ;;
      success:) cause="There is no free port in $FIRST–$((FIRST + PORTS - 1)) for this job's cache server, so none was started." ;;
      success:*) cause="This job's cache server did not come up on 127.0.0.1:${PORT:-} (the steps above say why)." ;;
      *) cause="The step could not read the item $item from the vault ${VAULT:-} (the step above says why)." ;;
    esac
    echo "$var=none" >>"$GITHUB_ENV"
    echo "Turbo runs without the $CACHE remote cache: $cause"
    echo "::warning title=Turbo runs without the $CACHE remote cache::$cause"
    ;;
  *)
    echo "usage: turbo-cache.sh plan|check|announce" >&2
    exit 2
    ;;
esac
