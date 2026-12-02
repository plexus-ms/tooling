# The module under test, called once with fixed values, and everything it
# outputs as one object, so that a test can name the outputs it has.
module "host" {
  source = "../.."

  name                     = "runner-a"
  owner                    = "acme"
  plexus_version           = "0.140.0"
  slots                    = { repo = { count = 1, memory = "4g" } }
  iam_admins               = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample alice@example"] }]
  op_service_account_token = "ops_ProbeTokenValue-0123456789"
  ssh_keys                 = ["breakglass"]
}

output "all" {
  value = module.host
}

terraform {
  required_providers {
    hcloud = {
      source = "hetznercloud/hcloud"
    }
  }
}

# The test mocks it; validation only wants a token of the right length.
provider "hcloud" {
  token = format("%064d", 0)
}
