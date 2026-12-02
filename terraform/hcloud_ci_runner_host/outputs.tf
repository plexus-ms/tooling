output "name" {
  description = "The machine's name, which is also its hostname and the prefix of its runners' names."
  value       = hcloud_server.host.name
}

output "ipv4_address" {
  description = "The machine's public IPv4 address."
  value       = hcloud_server.host.ipv4_address
}

output "ipv6_address" {
  description = "The machine's public IPv6 address."
  value       = hcloud_server.host.ipv6_address
}
