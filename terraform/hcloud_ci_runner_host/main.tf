# One CI runner host at Hetzner Cloud: a machine from the stock Debian 13
# image, created by one `module` block and destroyed by removing it. A host is
# replaced, never updated: the provider forces a new machine on any change to
# the user-data (hcloud 1.71, internal/server/resource.go), so a new Plexus
# version or a new slot config is a new machine.
#
# The user-data does one thing: it installs the collections plexus.host and
# plexus.ci at the Plexus version and runs plexus.ci.playbook on the machine
# itself, with the slots and the owner as values and one secret, a service
# account token for the vault <owner>-ci-host, from which the playbook reads
# the rest. The role is the implementation; the user-data holds no logic, and
# is rendered by ../ci_runner_host_user_data, which a machine of another kind
# can use alone. The user-data holds the token, so a plan file of the caller
# does too, and the state keeps a hash of it: the module marks it sensitive,
# which keeps it out of the plan's text, not out of the files.
#
# The vault's item mail-relay (server, port, mode, username, password,
# from-address, mailto) is the tenant's mail relay, through which the host
# mails the tenant when a unit of its own fails, its disk passes the
# housekeeping's threshold, or a slot cannot register for minutes. A vault
# without it gives a host that is set up all the same, sends no mail, and
# says so in its journal; a host takes a new item only when it is replaced.
# The playbook's vars/vault.yml names every item it reads.
#
# What the module creates: the machine, and a firewall attached to it at
# creation. A runner host needs nothing inbound at the provider: the slots
# poll the forge, and the cache servers listen on loopback and, with
# turbo_cache_overlay, on the overlay. So the firewall admits no inbound
# traffic at all, and how to reach the host follows from what the caller sets:
#
#   - a host with a delivery slot, or with turbo_cache_overlay, joins the
#     overlay and is administered over it;
#   - a host with only repo slots, no overlay and no ssh_source_ips has no way
#     in but the provider's console;
#   - ssh_source_ips opens TCP port 22 to the networks named. The host's own
#     firewall (plexus.host) opens 22 to everyone, so the provider's firewall
#     is then the only filter on who may reach sshd.
#
# Before the block is removed, the operator runs `ci-runner-unregister` on the
# host as root, by whatever way the host is reached, as above.
#
# Hetzner's firewall is stateful and denies inbound traffic no rule names;
# with no outbound rule, which the module does not give, all outbound traffic
# is allowed (docs.hetzner.com/cloud/firewalls/faq). The host's rule on the
# provider's metadata addresses is the playbook's.
#
# It creates no DNS record, no vault item and no overlay policy. The Plexus
# version is a variable and the module's own source ref the caller's, so
# cutting a version rewrites nothing here.
locals {
  # The stock image the baseline (PLX-Host) is written for.
  image = "debian-13"
  # What the machine and its firewall are, for whoever lists the project.
  labels = { "plexus-ci" = "runner-host" }
}

module "user_data" {
  source = "../ci_runner_host_user_data"

  name                     = var.name
  owner                    = var.owner
  plexus_version           = var.plexus_version
  slots                    = var.slots
  turbo_cache_overlay      = var.turbo_cache_overlay
  overlay_management_url   = var.overlay_management_url
  iam_admins               = var.iam_admins
  op_service_account_token = var.op_service_account_token
}

resource "hcloud_firewall" "host" {
  name   = var.name
  labels = local.labels

  dynamic "rule" {
    for_each = length(var.ssh_source_ips) > 0 ? [1] : []
    content {
      description = "SSH from the networks the caller named"
      direction   = "in"
      protocol    = "tcp"
      port        = "22"
      source_ips  = var.ssh_source_ips
    }
  }
}

resource "hcloud_server" "host" {
  name         = var.name
  server_type  = var.server_type
  location     = var.location
  image        = local.image
  ssh_keys     = var.ssh_keys
  labels       = local.labels
  firewall_ids = [hcloud_firewall.host.id]
  user_data    = module.user_data.user_data

  # The keys and the image only matter when the machine is created, as for
  # the other hcloud module here; either one changing would otherwise replace
  # a machine that is working.
  lifecycle {
    ignore_changes = [ssh_keys, image]
  }
}
