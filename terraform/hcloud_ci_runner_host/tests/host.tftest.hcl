# One runner host at Hetzner Cloud, through the module's variables, outputs
# and the resources a plan holds, against a mocked provider: nothing is
# created and no token is given.

mock_provider "hcloud" {
  mock_resource "hcloud_server" {
    defaults = {
      id           = "4242"
      ipv4_address = "192.0.2.10"
      ipv6_address = "2001:db8::1"
    }
  }

  mock_resource "hcloud_firewall" {
    defaults = {
      id = "7"
    }
  }
}

variables {
  name           = "runner-a"
  owner          = "acme"
  plexus_version = "0.140.0"
  slots = {
    repo     = { count = 2, memory = "8g" }
    delivery = { count = 1, memory = "2g" }
  }
  iam_admins               = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample alice@example"] }]
  op_service_account_token = "ops_ExampleTokenValue-0123456789"
  ssh_keys                 = ["breakglass"]
}

# First, since the keys only matter at the machine's creation: the runs after
# it find the machine created and ignore them, as a real plan does.
run "gives_root_the_keys_named_for_its_first_boot" {
  command = apply

  variables {
    ssh_keys = ["breakglass"]
  }

  assert {
    condition     = hcloud_server.host.ssh_keys == tolist(["breakglass"])
    error_message = "The project's keys named by the caller are the machine's."
  }
}

run "creates_one_machine_as_named_from_the_stock_image" {
  command = apply

  assert {
    condition     = hcloud_server.host.name == "runner-a"
    error_message = "The machine is named as given."
  }

  assert {
    condition     = hcloud_server.host.image == "debian-13"
    error_message = "The machine is the stock Debian 13 image: the roles do everything else."
  }

  assert {
    condition     = hcloud_server.host.server_type != "" && hcloud_server.host.location != ""
    error_message = "The type and the location have defaults."
  }
}

run "takes_another_type_and_location" {
  command = apply

  variables {
    server_type = "ccx33"
    location    = "hel1"
  }

  assert {
    condition     = hcloud_server.host.server_type == "ccx33" && hcloud_server.host.location == "hel1"
    error_message = "The type and the location are the caller's to choose."
  }
}

run "gives_the_machine_the_rendered_user_data" {
  command = apply

  assert {
    condition     = hcloud_server.host.user_data == module.user_data.user_data
    error_message = "The machine's user-data is the rendering module's."
  }

  assert {
    condition = (
      yamldecode(nonsensitive(hcloud_server.host.user_data)).hostname == "runner-a"
      && strcontains(nonsensitive(hcloud_server.host.user_data), "version: 0.140.0")
      && strcontains(nonsensitive(hcloud_server.host.user_data), "\"repo\":{\"count\":2,\"memory\":\"8g\"}")
    )
    error_message = "The user-data names the host, pins the version and names the slots as given."
  }
}

run "keeps_the_secret_out_of_the_plan_and_the_outputs" {
  command = apply

  assert {
    condition     = issensitive(hcloud_server.host.user_data)
    error_message = "The user-data holds the token: a plan must show it as sensitive."
  }

  assert {
    condition     = !strcontains(jsonencode([output.name, output.ipv4_address, output.ipv6_address]), "ops_ExampleTokenValue")
    error_message = "No output holds the token."
  }

  assert {
    condition     = !issensitive(output.name) && !strcontains(nonsensitive(hcloud_server.host.user_data), "op://")
    error_message = "The outputs are plain, and no vault pointer is in the user-data."
  }
}

run "outputs_the_name_and_the_addresses" {
  command = apply

  assert {
    condition     = output.name == "runner-a" && output.ipv4_address == "192.0.2.10" && output.ipv6_address == "2001:db8::1"
    error_message = "The outputs are the machine's name and its two addresses."
  }
}

run "admits_no_inbound_traffic_by_default" {
  command = apply

  assert {
    condition     = length(hcloud_firewall.host.rule) == 0
    error_message = "A host is administered over the overlay: with no source given the firewall has no inbound rule."
  }

  assert {
    condition     = contains(hcloud_server.host.firewall_ids, tonumber(hcloud_firewall.host.id))
    error_message = "The firewall must be attached to the machine at its creation."
  }
}

run "admits_ssh_from_the_given_sources_alone" {
  command = apply

  variables {
    ssh_source_ips = ["203.0.113.0/24", "2001:db8:1::/48"]
  }

  assert {
    condition = (
      length(hcloud_firewall.host.rule) == 1
      && [for rule in hcloud_firewall.host.rule : rule.direction][0] == "in"
      && [for rule in hcloud_firewall.host.rule : rule.protocol][0] == "tcp"
      && [for rule in hcloud_firewall.host.rule : rule.port][0] == "22"
      && toset([for rule in hcloud_firewall.host.rule : rule.source_ips][0]) == toset(["203.0.113.0/24", "2001:db8:1::/48"])
    )
    error_message = "The one inbound rule is SSH from the given sources."
  }
}

run "refuses_a_source_that_is_no_network" {
  command = plan

  variables {
    ssh_source_ips = ["everywhere"]
  }

  expect_failures = [var.ssh_source_ips]
}

run "labels_the_machine_and_its_firewall_as_runner_hosts" {
  command = apply

  assert {
    condition     = hcloud_server.host.labels["plexus-ci"] == "runner-host" && hcloud_firewall.host.labels["plexus-ci"] == "runner-host"
    error_message = "The machine and its firewall carry the label that says what they are."
  }
}

run "refuses_a_machine_with_no_ssh_key" {
  command = plan

  variables {
    ssh_keys = []
  }

  expect_failures = [var.ssh_keys]
}

run "passes_the_overlay_values_to_the_user_data" {
  command = plan

  variables {
    turbo_cache_overlay    = true
    overlay_management_url = "https://netbird.example.org:443"
  }

  assert {
    condition = (
      strcontains(nonsensitive(hcloud_server.host.user_data), "\"turbo_cache_overlay\":true")
      && strcontains(nonsensitive(hcloud_server.host.user_data), "\"netbird_management_url\":\"https://netbird.example.org:443\"")
    )
    error_message = "turbo_cache_overlay and overlay_management_url must reach the playbook's values."
  }
}

run "leaves_the_connect_server_out_of_the_user_data_when_off" {
  command = plan

  assert {
    condition     = !strcontains(nonsensitive(hcloud_server.host.user_data), "actions_runners_connect")
    error_message = "A host with the Connect server off must get the user-data it always got."
  }
}

run "passes_the_connect_server_on_to_the_user_data" {
  command = plan

  variables {
    connect_server = true
  }

  assert {
    condition     = strcontains(nonsensitive(hcloud_server.host.user_data), "\"actions_runners_connect\":true")
    error_message = "connect_server must reach the playbook's values as actions_runners_connect."
  }
}

# The keys and the image only matter when the machine is created: a later
# change must not replace a machine that works. The machine of the first run
# is the one the state holds.
run "ignores_a_later_change_of_the_keys" {
  command = plan

  variables {
    ssh_keys = ["another-key"]
  }

  assert {
    condition     = hcloud_server.host.ssh_keys == tolist(["breakglass"])
    error_message = "A change of the keys must plan no replacement: ssh_keys is ignored after creation."
  }
}

run "marks_the_token_sensitive" {
  command = plan

  assert {
    condition     = issensitive(var.op_service_account_token)
    error_message = "The token's variable is sensitive."
  }
}

run "has_no_output_but_the_name_and_the_addresses" {
  command = apply

  module {
    source = "./tests/probe"
  }

  assert {
    condition     = toset(nonsensitive(keys(output.all))) == toset(["name", "ipv4_address", "ipv6_address"])
    error_message = "The module outputs the machine's name and addresses, and nothing that could hold the user-data."
  }

  assert {
    condition     = !strcontains(nonsensitive(jsonencode(output.all)), "ops_ProbeTokenValue")
    error_message = "No output holds the token."
  }
}

# A function whose value changes from one plan to the next would give a new
# user-data, and so a new machine, with nothing else changed.
run "uses_nothing_that_changes_between_plans" {
  command = plan

  assert {
    condition     = hcloud_server.host.name != "" && !anytrue([for f in fileset(".", "**/*.{tf,tftpl}") : can(regex("(timestamp|uuid|bcrypt|rsadecrypt)\\s*\\(", endswith(f, ".tf") ? replace(file(f), "/(?m)^\\s*(#|//).*$/", "") : file(f)))])
    error_message = "The module's files use a function whose value changes between plans."
  }
}
