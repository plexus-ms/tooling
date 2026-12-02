# hcloud_ci_runner_host

One CI runner host at Hetzner Cloud: a machine from the stock Debian 13 image that sets itself up from its user-data, created by one `module` block and destroyed by removing it.
The header of `main.tf` says what the user-data does, what the module opens and why; `variables.tf` documents every variable.
The user-data is rendered by [`../ci_runner_host_user_data`](../ci_runner_host_user_data), which a machine of another kind can use alone.

```hcl
terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.60"
    }
  }
}

provider "hcloud" {
  token = var.hcloud_token
}

module "runner_host" {
  # The ref is the Plexus version the module is taken at; plexus_version is the version the host installs.
  source = "git::https://github.com/plexus-ms/tooling.git//terraform/hcloud_ci_runner_host?ref=0.140.0"

  name           = "ci-1"
  owner          = "acme"
  plexus_version = "0.140.0"
  # 2 x 4g + 2g, and BuildKit's 4g, fit the default type's 16 GB.
  slots = {
    repo     = { count = 2, memory = "4g" }
    delivery = { count = 1, memory = "2g" }
  }
  iam_admins               = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAA… alice"] }]
  ssh_keys                 = ["breakglass"]
  op_service_account_token = var.op_service_account_token
}
```

The root declares the provider itself: a bare `provider "hcloud" {}` would resolve to `hashicorp/hcloud`, which does not exist.
