# Born from plexus-ms/tooling, templates/repo-operations, and the tenant's: plx update never changes it. The state is the only record of which hosts exist, so a lost one leaves billed machines nobody manages: keep it somewhere durable and private, and replace this local backend with that place.
# It holds a hash of each host's user-data, not the bootstrap token; a saved plan file (plan -out) holds the token in clear, so keep none. Commit .terraform.lock.hcl, which init writes.
terraform {
  backend "local" {
    path = "terraform.tfstate"
  }
}
