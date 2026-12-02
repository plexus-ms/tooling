# hcloud_ci_runner_host

One CI runner host at Hetzner Cloud: a machine from the stock Debian 13 image that sets itself up from its user-data, created by one `module` block and destroyed by removing it.
The header of `main.tf` says what the user-data does, what the module opens and why; `variables.tf` documents every variable.
The user-data is rendered by [`../ci_runner_host_user_data`](../ci_runner_host_user_data), which a machine of another kind can use alone.

```hcl
module "runner_host" {
  # The ref is the Plexus version the module is taken at; plexus_version is the version the host installs.
  source = "git::https://github.com/plexus-ms/tooling.git//terraform/hcloud_ci_runner_host?ref=0.140.0"

  name           = "ci-1"
  owner          = "acme"
  plexus_version = "0.140.0"
  slots = {
    repo     = { count = 2, memory = "8g" }
    delivery = { count = 1, memory = "2g" }
  }
  iam_admins               = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAA… alice"] }]
  op_service_account_token = var.op_service_account_token
}
```
