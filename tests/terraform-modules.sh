#!/bin/sh
# The Terraform modules under terraform/ that carry tests (tests/*.tftest.hcl),
# held to the repo's checks by `mise check` and `mise test`:
#
#   tests/terraform-modules.sh check    terraform fmt -check, then validate
#                                       (after init, where the module is not
#                                       set up), in each such module
#   tests/terraform-modules.sh test     terraform test in each, which fails
#                                       when no module has tests
#   tests/terraform-modules.sh offline  check and test again with every
#                                       connection to a registry refused,
#                                       which holds that a module already set
#                                       up needs no network
#
# No provider is configured with a token and nothing is created: the tests
# mock the providers, and init only fetches their schemas, from the registry,
# into a plugin cache that every module and run shares. Init runs only where
# a module is not set up already.
set -eu
cd "$(dirname "$0")/.."
export TF_IN_AUTOMATION=1
TF_PLUGIN_CACHE_DIR=${TF_PLUGIN_CACHE_DIR:-$PWD/node_modules/.cache/terraform-plugins}
export TF_PLUGIN_CACHE_DIR
mkdir -p "$TF_PLUGIN_CACHE_DIR"

if [ "${1:-}" = offline ]; then
  # A proxy that refuses everything: any call to a registry fails.
  export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9
  "$0" check
  "$0" test
  # An invalid module, already set up, shows what is wrong with it and not
  # the registry's refusal: a copy of every module with one reference broken.
  copy=$(mktemp -d)
  trap 'rm -rf "$copy"' EXIT
  cp -a terraform/. "$copy"
  printf 'output "broken" {\n  value = var.undeclared_by_the_offline_test\n}\n' >>"$copy/hcloud_ci_runner_host/outputs.tf"
  if shown=$(TERRAFORM_MODULES_DIR=$copy "$0" check 2>&1); then
    echo "terraform-modules: a module with an undeclared variable passed check" >&2
    exit 1
  fi
  case $shown in
    *undeclared_by_the_offline_test*) exit 0 ;;
    *) printf '%s\n' "$shown" >&2; echo "terraform-modules: check offline did not show the validation error" >&2; exit 1 ;;
  esac
fi

modules=
for dir in "${TERRAFORM_MODULES_DIR:-terraform}"/*/; do
  ls "$dir"tests/*.tftest.hcl >/dev/null 2>&1 && modules="$modules ${dir%/}"
done
[ -n "$modules" ] || { echo "terraform-modules: no module under terraform/ has tests" >&2; exit 1; }

# init needs the registry. A module is set up when init has left its modules
# file and, where a lock file names providers, the providers: then init is
# skipped, and a validation error shows as it is.
setup() {
  if [ -f "$1/.terraform/modules/modules.json" ] &&
    { [ ! -f "$1/.terraform.lock.hcl" ] || [ -d "$1/.terraform/providers" ]; }; then
    return
  fi
  terraform -chdir="$1" init -backend=false -input=false >/dev/null
}

for module in $modules; do
  case ${1:-} in
    check)
      terraform fmt -check -recursive -diff "$module"
      setup "$module"
      terraform -chdir="$module" validate
      ;;
    test)
      setup "$module"
      terraform -chdir="$module" test
      ;;
    *)
      echo "usage: terraform-modules.sh check|test|offline" >&2
      exit 2
      ;;
  esac
done
