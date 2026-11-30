#!/usr/bin/env bash
# The two phases of the step turbo-cache (action.yml beside this file) that
# are its own, around the vault's read and the server's start, which are
# actions of their own:
#
#   plan      Which bucket and vault item the cache (CACHE, `shared` or
#             `trusted`) names for the owner (OWNER), and whether the job can
#             read the vault (VAULT): through the runner's Connect server
#             (OP_CONNECT_HOST and OP_CONNECT_TOKEN, as a slot of a runner host
#             has them) or with the service account (SERVICE_ACCOUNT, `true`
#             when the caller passed its token). For the server: the first
#             free port from 8585 up, since the slots of a runner host share
#             its loopback, and a token minted for this job, masked in the log,
#             without which another job on the host could read and write the
#             bucket through the server. Outputs: read, connect, vault, item,
#             bucket, port, token.
#   announce  Tells turbow (repo-turbo) where the server is, through the job's
#             environment: PLX_TURBO_SHARED or PLX_TURBO_TRUSTED with the
#             server's address and PLX_TURBO_<CACHE>_TOKEN with the job's token
#             when the keys were read (KEYS, the outcome of the read: `success`)
#             and the server came up (SERVER, the outcome of its start) on PORT
#             with TOKEN; else the variable is `none`, and the step says why the
#             job runs without that remote cache, in one line of the log and in
#             one warning on the run: no vault to read (`skipped`), an item it
#             could not read (`failure`, the step above says why), or a server
#             that did not come up. In these three the job runs on.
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

case ${1:-} in
  plan)
    connect=false
    if [ -n "${OP_CONNECT_HOST:-}" ] && [ -n "${OP_CONNECT_TOKEN:-}" ]; then connect=true; fi
    read=$connect
    if [ "${SERVICE_ACCOUNT:-false}" = true ]; then read=true; fi
    port=8585
    while (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do port=$((port + 1)); done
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
  announce)
    if [ "${KEYS:-}" = success ] && [ "${SERVER:-}" = success ]; then
      {
        echo "$var=http://127.0.0.1:${PORT:?}"
        echo "${var}_TOKEN=${TOKEN:?}"
      } >>"$GITHUB_ENV"
      echo "The $CACHE remote cache: a server on 127.0.0.1:$PORT."
      exit 0
    fi
    case ${KEYS:-} in
      skipped) cause="This job has no vault to read the item $item from." ;;
      success) cause="The cache server did not come up on 127.0.0.1:${PORT:-} (the step above says why)." ;;
      *) cause="The step could not read the item $item from the vault ${VAULT:-} (the step above says why)." ;;
    esac
    echo "$var=none" >>"$GITHUB_ENV"
    echo "Turbo runs without the $CACHE remote cache: $cause"
    echo "::warning title=Turbo runs without the $CACHE remote cache::$cause"
    ;;
  *)
    echo "usage: turbo-cache.sh plan|announce" >&2
    exit 2
    ;;
esac
