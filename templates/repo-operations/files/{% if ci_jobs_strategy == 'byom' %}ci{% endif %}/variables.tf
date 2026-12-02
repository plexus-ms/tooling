# Generated from plexus-ms/tooling, templates/repo-operations: edit the template, never this file.
# The inputs of the root: the hosts and the tenant's usual values (hosts.auto.tfvars), and the bootstrap token (TF_VAR_op_service_account_token, from secrets.env).
variable "op_service_account_token" {
  description = "The one secret of a host: a service account token that reads the vault <owner>-ci-host."
  type        = string
  sensitive   = true
}

variable "defaults" {
  description = "The tenant's usual values, taken by a host that names none of its own. Every attribute is the module's input of the same name."
  type = object({
    slots                  = map(object({ count = number, memory = string }))
    server_type            = string
    location               = string
    ssh_source_ips         = list(string)
    turbo_cache_overlay    = bool
    overlay_management_url = string
    iam_admins             = list(object({ name = string, ssh_keys = list(string) }))
    ssh_keys               = list(string)
  })
}

variable "hosts" {
  description = "The runner hosts that exist, by name; each entry may set any attribute of defaults for itself."
  type = map(object({
    slots                  = optional(map(object({ count = number, memory = string })))
    server_type            = optional(string)
    location               = optional(string)
    ssh_source_ips         = optional(list(string))
    turbo_cache_overlay    = optional(bool)
    overlay_management_url = optional(string)
    iam_admins             = optional(list(object({ name = string, ssh_keys = list(string) })))
    ssh_keys               = optional(list(string))
  }))
}
