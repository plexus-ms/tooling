# The user-data of one CI runner host (§ 7.9 to § 7.11 of the pipeline's
# decisions), rendered and nothing else: no provider, no resource. A machine
# of any kind, created by whatever means, given this text at its creation sets
# itself up. The user-data installs ansible-core, git and the vault's CLI,
# installs the collections plexus.host and plexus.ci from the repo's git
# source at the Plexus version, writes the playbook's values as a file and
# runs `ansible-playbook plexus.ci.playbook` on the host itself. The role is
# the implementation; the user-data states the host and holds no logic.
#
# The output carries the one secret, so it is sensitive, and so is the state
# or plan file of a caller that keeps it. The text is a function of the
# variables alone: the same variables give the same text, and a change to any
# of them gives a machine that is created again, never updated (§ 7.12).
locals {
  values = merge(
    {
      ci_owner              = var.owner
      iam_admins            = var.iam_admins
      actions_runners_slots = var.slots
      turbo_cache_overlay   = var.turbo_cache_overlay
    },
    var.overlay_management_url == "" ? {} : { netbird_management_url = var.overlay_management_url },
  )
}
