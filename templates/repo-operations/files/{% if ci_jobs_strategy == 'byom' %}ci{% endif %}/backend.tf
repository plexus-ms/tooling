# Born from plexus-ms/tooling, templates/repo-operations, and the tenant's: plx update never changes it. The state is the record of which hosts exist.
# The state holds every host's user-data and so the bootstrap token: keep it in a private place, and replace this local file with that place's backend.
terraform {
  backend "local" {
    path = "terraform.tfstate"
  }
}
