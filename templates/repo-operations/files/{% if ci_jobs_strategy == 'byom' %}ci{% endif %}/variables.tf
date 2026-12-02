# Generated from plexus-ms/tooling, templates/repo-operations: edit the template, never this file.
# The inputs of the root: the hosts and the tenant's usual values (hosts.auto.tfvars), and the bootstrap token (TF_VAR_op_service_account_token, from secrets.env).
variable "op_service_account_token" {
  description = "The one secret of a host: a service account token that reads the vault <owner>-ci-host."
  type        = string
  sensitive   = true
}

locals {
  # The attributes of a host, each the module's input of the same name; the module checks their types.
  attributes = ["slots", "server_type", "location", "ssh_source_ips", "turbo_cache_overlay", "overlay_management_url", "iam_admins", "ssh_keys"]
}

variable "defaults" {
  description = "The tenant's usual values, taken by a host that names none of its own: every attribute, and no other key."
  type        = any

  validation {
    condition     = length(setsubtract(keys(var.defaults), local.attributes)) == 0 && length(setsubtract(local.attributes, keys(var.defaults))) == 0
    error_message = "defaults holds exactly the attributes ${join(", ", local.attributes)}; unknown: [${join(", ", setsubtract(keys(var.defaults), local.attributes))}], missing: [${join(", ", setsubtract(local.attributes, keys(var.defaults)))}]."
  }
}

variable "hosts" {
  description = "The runner hosts that exist, by name; each entry may set any attribute of defaults for itself, and no other key."
  type        = any

  validation {
    condition     = alltrue([for name, host in var.hosts : length(setsubtract(keys(host), local.attributes)) == 0])
    error_message = "A host sets only attributes of defaults (${join(", ", local.attributes)}); unknown: [${join(", ", flatten([for name, host in var.hosts : [for key in setsubtract(keys(host), local.attributes) : "${name}.${key}"]]))}]."
  }
}
