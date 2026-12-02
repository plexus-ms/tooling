# One CI runner host at Hetzner Cloud: a machine from the stock Debian 13
# image, created by one `module` block and destroyed by removing it (§ 7.9,
# § 7.12 and § 7.13 of the pipeline's decisions). A host is replaced, never
# updated: a change to any variable that reaches the user-data, a new Plexus
# version or a new slot config among them, is a new machine, and so is a
# change to the user-data of the same text (the provider forces it, per the
# documentation of hcloud 1.71).
#
# The user-data does one thing: it installs the collections plexus.host and
# plexus.ci at the Plexus version and runs plexus.ci.playbook on the machine
# itself, with the slots and the owner as values and one secret, a service
# account token for the vault <owner>-ci-host, from which the playbook reads
# the rest. The role is the implementation; the user-data holds no logic, and
# is rendered by ../ci_runner_host_user_data, which a machine of another kind
# can use alone. The user-data holds the token, so the caller's state and plan
# files do too: keep them as secret as the token. The module marks the
# user-data sensitive, which keeps it out of the plan's text.
#
# What the module creates: the machine, and a firewall attached to it at
# creation. The firewall admits no inbound traffic at all, since the runner
# polls the forge and the host is administered over the overlay, where it
# joins one; ssh_source_ips opens TCP port 22 to the networks named, for a
# host that has no overlay. Outbound traffic is not restricted by the firewall.
# The host's own firewall (plexus.host) and its rule on the provider's
# metadata addresses are the playbook's.
#
# It creates no DNS record, no vault item and no overlay policy. The version
# is a variable and the module's own source ref is the caller's, so cutting a
# Plexus version rewrites nothing here.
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
