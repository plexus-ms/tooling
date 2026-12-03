variable "name" {
  description = "The host's name: its hostname, and the prefix of its slots' runner names at the forge, so no two hosts of a tenant share one."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.name))
    error_message = "name must be a hostname: lowercase letters, digits and hyphens, not starting or ending with a hyphen, at most 63 characters."
  }
}

variable "owner" {
  description = "The tenant's forge organisation: where the slots register. It names the vault <owner>-ci-host that the host reads."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$", var.owner))
    error_message = "owner must be a forge organisation's name: letters, digits and inner hyphens."
  }
}

variable "plexus_version" {
  description = "The Plexus version of the collections plexus.host and plexus.ci that the host installs, as a plain semver tag, e.g. 0.140.0."
  type        = string

  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.plexus_version))
    error_message = "plexus_version must be a plain semver tag such as 0.140.0, without a v."
  }
}

variable "slots" {
  description = "The slots by kind, repo and delivery, each with a count and a memory cap as docker run --memory takes it (8g; empty is no limit)."
  type        = map(object({ count = number, memory = string }))

  validation {
    condition     = alltrue([for kind in keys(var.slots) : contains(["repo", "delivery"], kind)])
    error_message = "slots has the kinds repo and delivery and no other."
  }

  validation {
    condition     = alltrue([for slot in values(var.slots) : slot.count >= 0 && floor(slot.count) == slot.count])
    error_message = "A slot's count is a whole number, 0 or more."
  }

  validation {
    condition     = alltrue([for slot in values(var.slots) : can(regex("^([0-9]+[bkmg]?)?$", slot.memory))])
    error_message = "A slot's memory is a number with an optional unit b, k, m or g, or empty for no limit."
  }
}

variable "turbo_cache_overlay" {
  description = "Whether the host also serves its two cache servers on the tenant's overlay, as the tenant's cache host. A host with a delivery slot joins the overlay either way."
  type        = bool
  default     = false
}

variable "connect_server" {
  description = "Whether the host runs a 1Password Connect server of its own, which its slots read the vault <owner>-ci through. The playbook reads the credentials and the token from the item 1password-connect of the vault <owner>-ci-host. With it, a slot's token reads everything the Connect server's vault holds, the deploy key too."
  type        = bool
  default     = false
}

variable "overlay_management_url" {
  description = "The overlay's management server, where it is not NetBird's own; empty leaves the role's default."
  type        = string
  default     = ""
}

variable "iam_admins" {
  description = "The people who administer the host, [{ name, ssh_keys }], public keys only. At least one: root logins close on the first run."
  type        = list(object({ name = string, ssh_keys = list(string) }))

  validation {
    condition     = length(var.iam_admins) > 0 && alltrue([for admin in var.iam_admins : length(admin.ssh_keys) > 0])
    error_message = "iam_admins needs at least one admin, each with at least one SSH key."
  }
}

variable "op_service_account_token" {
  description = "The user-data's one secret: a service account token that reads the vault <owner>-ci-host."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Za-z0-9._~+/=-]+$", var.op_service_account_token))
    error_message = "op_service_account_token must be a single token without spaces or quotes."
  }
}
