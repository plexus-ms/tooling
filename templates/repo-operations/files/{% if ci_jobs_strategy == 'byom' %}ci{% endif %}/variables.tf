# Generated from plexus-ms/tooling, templates/repo-operations: edit the template, never this file.
# The inputs of the root: the hosts and the tenant's usual values (hosts.auto.tfvars), and the bootstrap token (TF_VAR_op_service_account_token, from secrets.env).
variable "op_service_account_token" {
  description = "The one secret of a host: a service account token that reads the vault <owner>-ci-host."
  type        = string
  sensitive   = true
}

locals {
  # The attributes of a host, each the module's input of the same name; the module checks their types.
  attributes = ["slots", "server_type", "location", "ssh_source_ips", "turbo_cache_overlay", "connect_server", "overlay_management_url", "iam_admins", "ssh_keys"]

  # What a hosts file that lacks an attribute means by it: an attribute may get a fallback only where its fallback leaves the user-data of the hosts that exist byte for byte as it was, so that taking a version replaces none of them. A file born before the attribute existed then plans as it is; every other attribute must be in defaults.
  fallbacks = { connect_server = false }
}

variable "defaults" {
  description = "The tenant's usual values, taken by a host that names none of its own: every attribute but those with a fallback, and no other key, and none null. connect_server turns on a 1Password Connect server of the host's own: every slot of the host, repo and delivery, then reads the whole CI vault through it, the deploy key included, and whether one set of Connect credentials serves several hosts at once is untried."
  type        = any

  validation {
    condition     = can(keys(var.defaults))
    error_message = "defaults is an object of the attributes ${join(", ", local.attributes)}, not a list or a single value."
  }

  validation {
    condition     = can(keys(var.defaults)) ? length(setsubtract(keys(var.defaults), local.attributes)) == 0 && length(setsubtract(setsubtract(local.attributes, keys(local.fallbacks)), keys(var.defaults))) == 0 : true
    error_message = "defaults holds exactly the attributes ${join(", ", local.attributes)}; unknown: [${join(", ", try(setsubtract(keys(var.defaults), local.attributes), []))}], missing: [${join(", ", try(setsubtract(setsubtract(local.attributes, keys(local.fallbacks)), keys(var.defaults)), []))}]."
  }

  validation {
    condition     = can(keys(var.defaults)) ? length([for key, value in var.defaults : key if value == null]) == 0 : true
    error_message = "defaults holds no null: ${join(", ", try([for key, value in var.defaults : "defaults.${key} is null" if value == null], []))}."
  }
}

variable "hosts" {
  description = "The runner hosts that exist, by name; each entry may set any attribute of defaults for itself, and no other key, and none null."
  type        = any

  validation {
    condition     = can(keys(var.hosts))
    error_message = "hosts is an object of host names to objects, not a list or a single value: hosts is an object of host names, not a list."
  }

  validation {
    condition     = can(keys(var.hosts)) ? alltrue([for host in values(var.hosts) : can(keys(host))]) : true
    error_message = "Each host is an object of attributes of defaults; not an object: [${join(", ", try([for name, host in var.hosts : name if !can(keys(host))], []))}]."
  }

  validation {
    condition     = (can(keys(var.hosts)) ? alltrue([for host in values(var.hosts) : can(keys(host))]) : false) ? alltrue([for host in values(var.hosts) : length(setsubtract(keys(host), local.attributes)) == 0]) : true
    error_message = "A host sets only attributes of defaults (${join(", ", local.attributes)}); unknown: [${join(", ", try(flatten([for name, host in var.hosts : [for key in setsubtract(keys(host), local.attributes) : "${name}.${key}"]]), []))}]."
  }

  validation {
    condition     = (can(keys(var.hosts)) ? alltrue([for host in values(var.hosts) : can(keys(host))]) : false) ? alltrue([for host in values(var.hosts) : length([for key, value in host : key if value == null]) == 0]) : true
    error_message = "A host leaves an attribute out to take the default, and sets none to null: ${join(", ", try(flatten([for name, host in var.hosts : [for key, value in host : "${name}.${key} is null" if value == null]]), []))}."
  }
}
