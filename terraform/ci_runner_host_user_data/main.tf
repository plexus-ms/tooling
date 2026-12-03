# The user-data of one CI runner host, rendered and nothing else: no provider,
# no resource. A machine of any kind, created by whatever means, given this
# text at its creation sets itself up. The user-data does exactly this:
#
#   - sets the hostname, which is also the prefix of the slots' runner names;
#   - updates the package index and installs ansible-core and git;
#   - writes /etc/plexus-ci/requirements.yml, the collections plexus.host and
#     plexus.ci from the repo's git source at the Plexus version;
#   - writes /etc/plexus-ci/values.yml, the playbook's values as JSON, which
#     keeps the flags booleans (root only);
#   - writes /etc/plexus-ci/token.env, the one secret, the service account
#     token for the vault <owner>-ci-host (root only), kept so that the
#     playbook can be run again by hand;
#   - installs the collections, then runs plexus.ci.playbook on the host.
#
# The role is the implementation: the playbook installs the vault's CLI and
# reads every other secret from the vault itself, among them the credentials
# and the token of a Connect server (connect_server) and the tenant's mail
# relay, the item mail-relay, without which the host sends no mail and says
# so in its journal. The user-data states the host and holds no logic.
#
# A setting added after the module first shipped is written only where it
# differs from the role's default, so that taking it replaces no host: the
# overlay's management server and connect_server are in the values file when
# set and absent otherwise. The values from the start are always written.
#
# The output carries the one secret, so it is sensitive, and so is the state
# or plan file of a caller that keeps it. The text is a function of the
# variables alone: the same variables give the same text, and a change to any
# of them gives a machine that is created again, never updated.
locals {
  values = merge(
    {
      ci_owner              = var.owner
      iam_admins            = var.iam_admins
      actions_runners_slots = var.slots
      turbo_cache_overlay   = var.turbo_cache_overlay
    },
    var.overlay_management_url == "" ? {} : { netbird_management_url = var.overlay_management_url },
    # Named only when on, so that the text of a host without a Connect server
    # is what it always was: a changed user-data is a new machine.
    var.connect_server ? { actions_runners_connect = true } : {},
  )
}
