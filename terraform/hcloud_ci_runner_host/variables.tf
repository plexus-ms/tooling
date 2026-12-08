variable "name" {
  description = "The host's name: the machine's name at Hetzner, its hostname, and the prefix of its slots' runner names at the forge. Unique per project and per tenant."
  type        = string
}

variable "owner" {
  description = "The tenant's forge organisation: where the slots register. It names the vault <owner>-ci-host that the host reads."
  type        = string
}

variable "plexus_version" {
  description = "The Plexus version of the collections plexus.host and plexus.ci that the host installs, as a plain semver tag, e.g. 0.140.0. A new version is a new machine."
  type        = string
}

variable "slots" {
  description = "The slots by kind, repo and delivery, each with a count and a memory cap as docker run --memory takes it (8g; empty is no limit). The sum of count times memory is the machine type's to afford."
  type        = map(object({ count = number, memory = string }))
}

variable "turbo_cache_overlay" {
  description = "Whether the host also serves its two cache servers on the tenant's overlay, as the tenant's cache host. A host with a delivery slot joins the overlay either way, and is then administered over it."
  type        = bool
  default     = false
}

variable "connect_server" {
  description = "Whether the host runs a 1Password Connect server of its own, which its slots read the vault <owner>-ci through, so that their reads spend none of the service account's budget. The playbook reads the credentials and the token from the item 1password-connect of the vault <owner>-ci-host. With it, a slot's token reads everything the Connect server's vault holds, the deploy key too; whether one set of credentials serves several hosts at once is untried. A change replaces the machine."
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
}

variable "op_service_account_token" {
  description = "The host's one secret: a service account token that reads the vault <owner>-ci-host. It reaches the machine inside its user-data."
  type        = string
  sensitive   = true
}

variable "server_type" {
  description = "The Hetzner Cloud server type. The default, cpx42, is 8 vCPU (AMD, shared), 16 GB of memory and 320 GB of disk (Hetzner's price list). Size it from the slots: the sum of each kind's count times memory, plus BuildKit's cap (4 GB by default), must fit in the machine's memory."
  type        = string
  default     = "cpx42"
}

variable "location" {
  description = "The Hetzner Cloud location the machine is created in."
  type        = string
  default     = "fsn1"
}

variable "ssh_source_ips" {
  description = "The networks, as CIDRs, that may reach the host's SSH port from outside. Empty, the default, admits no inbound traffic at all, for a host that is administered over the overlay or, with none, through the provider's console."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for cidr in var.ssh_source_ips : can(cidrhost(cidr, 0))])
    error_message = "ssh_source_ips are networks in CIDR notation, such as 203.0.113.0/24."
  }
}

variable "ssh_keys" {
  description = "Names or IDs of SSH keys of the Hetzner project, injected for root at the machine's creation. They are the way in until the playbook has made the admins; the playbook closes root's SSH login on its first run, and the keys then do nothing. At least one: without a key Hetzner mails a root password, which stays a working login at the provider's console for the host's life. Changing them replaces nothing."
  type        = list(string)

  validation {
    condition     = length(var.ssh_keys) > 0
    error_message = "ssh_keys needs at least one key: without one Hetzner mails a root password that stays valid at the console."
  }
}
