# Born from plexus-ms/tooling, templates/repo-operations, and the tenant's: plx update never changes it. The runner hosts that exist, and the tenant's usual values.
# A new Plexus version, which changes the two lines of main.tf that name it, replaces every host, and so does an edit of `defaults` to slots, turbo_cache_overlay, connect_server, overlay_management_url or iam_admins (they reach the user-data) or location, which replaces every host that does not set it itself; the plan says `must be replaced` there. A new server_type is resized in place, which powers the host off: power it on afterwards, ssh_source_ips changes the firewall in place, and ssh_keys is ignored after creation. Run `ci-runner-unregister` on a host as root before any apply that removes or replaces it, so that the forge lists none of its runners. Leaving byom removes the root's other files but not this file, the state or the hosts: destroy them first.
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
  # A 1Password Connect server of the host's own, which its slots read the CI vault through: every slot of the host, repo and delivery, then holds a token that reads the whole vault, the deploy key included. Whether one set of Connect credentials serves several hosts at once is untried. Its credentials are the item 1password-connect of the vault <owner>-ci-host.
  connect_server = false
}

# A host is its name and what it sets differently from the defaults: hosts = { "ci-1" = {}, "ci-2" = { location = "nbg1" } }
hosts = {}
