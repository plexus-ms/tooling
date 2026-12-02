# Born from plexus-ms/tooling, templates/repo-operations, and the tenant's: plx update never changes it. The runner hosts that exist, and the tenant's usual values.
# A new Plexus version or an edit of `defaults` replaces every host at the next apply: run `ci-runner-unregister` on a host as root before any apply that removes or replaces it, so that the forge lists none of its runners. Leaving byom removes the root's other files but not this file, the state or the hosts: destroy them first.
defaults = {
  slots = {
    repo     = { count = 2, memory = "4g" }
    delivery = { count = 1, memory = "2g" }
  }
  server_type            = "cpx42"
  location               = "fsn1"
  ssh_source_ips         = []
  turbo_cache_overlay    = false
  overlay_management_url = ""
  # The people who administer a host, [{ name, ssh_keys }], and the names of the project's SSH keys that open it until the first run.
  iam_admins = []
  ssh_keys   = []
}

# A host is its name and what it sets differently from the defaults: hosts = { "ci-1" = {}, "ci-2" = { location = "nbg1" } }
hosts = {}
