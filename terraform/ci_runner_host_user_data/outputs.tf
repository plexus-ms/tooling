output "user_data" {
  description = "The cloud-config for the host, which holds the service account token: hand it to a machine's creation and to nothing else."
  value = templatefile("${path.module}/user-data.yml.tftpl", {
    name           = var.name
    plexus_version = var.plexus_version
    values         = jsonencode(local.values)
    token          = var.op_service_account_token
  })
  sensitive = true
}
