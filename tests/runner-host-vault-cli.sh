#!/bin/sh
# Where plexus.ci.playbook installs the vault's CLI, from the order of its
# tasks (--list-tasks): the CLI's package takes the first free group id from
# 1000, which on a host whose first user sits at 1000 is 1001, the jobs'. So
# the jobs' group and user must exist before the package installs, and the
# CLI must be there before the first task that reads the vault. The install
# is a task file of its own (actions_runners, vault_cli) and the playbook
# names it once.
set -eu
tasks=$(ansible-playbook --list-tasks -i tests/inventory.yml plexus.ci.playbook)
line() { printf '%s\n' "$tasks" | grep -n -m1 -F -- "$1" | cut -d: -f1; }
fail() { echo "✗ $1" >&2; exit 1; }

group=$(line "Create the jobs' group")
user=$(line "Create the jobs' user")
package=$(line "Install the vault's CLI")
read=$(line "Read the secrets from the vault")
second=$(line "play #2")
[ -n "$group" ] && [ -n "$user" ] || fail "the jobs' group and user are not created by the playbook"
[ -n "$package" ] || fail "the playbook does not install the vault's CLI"
[ "$group" -lt "$package" ] && [ "$user" -lt "$package" ] || fail "the jobs' user is created after the vault's CLI is installed"
[ "$package" -lt "$read" ] || fail "the vault's CLI is installed after the first vault read"
[ "$package" -gt "$second" ] || fail "the vault's CLI is installed in the first play, before the host is locked down"
printf '%s\n' "$tasks" | grep -F "Install the vault's CLI" | grep -q -- "always" || fail "the install must run wherever the vault is read (tag always)"
echo "✓ the vault's CLI is installed after the jobs' user and before the vault is read"
