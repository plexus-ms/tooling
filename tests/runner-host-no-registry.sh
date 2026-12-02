#!/usr/bin/env bash
# Fails unless the CI collection holds nothing of the candidate registry: no
# file for it in the actions_runners role, no variable, no script, no
# housekeeping line, no item of the host vault, and nothing in the playbook's
# header or variable list. The patterns are written so that they do not match
# themselves.
set -euo pipefail
cd "$(dirname "$0")/.."

failed=0
if git ls-files ansible/ci | grep -i -E 'regis[t]ry'; then
  echo "✗ the files above are named for the candidate registry" >&2
  failed=1
fi
if git grep -n -i -E 'ci-regis[t]ry|actions_runners_regis[t]ry|regis[t]ry.pair|regis[t]ry-refresh|bucket-regis[t]ry|REGIS[T]RY(_[A-Z_]+)?=|REGIS[T]RY_[A-Z]+|storage key' -- ansible/ci; then
  echo "✗ the lines above hold something of the candidate registry" >&2
  failed=1
fi
[ "$failed" = 0 ] && echo "✓ the CI collection holds nothing of the candidate registry"
exit "$failed"
