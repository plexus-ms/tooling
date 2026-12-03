# The user-data of a runner host, through the module's variables and its one
# output; no provider is involved. The cloud-config is read back as YAML, and
# the files it writes as what they are, so that a test holds what a host gets
# and not how the template is spelled.

variables {
  name           = "runner-a"
  owner          = "acme"
  plexus_version = "0.140.0"
  slots = {
    repo     = { count = 2, memory = "8g" }
    delivery = { count = 1, memory = "2g" }
  }
  turbo_cache_overlay      = false
  iam_admins               = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample alice@example"] }]
  op_service_account_token = "ops_ExampleTokenValue-0123456789"
}

run "is_cloud_config" {
  command = plan

  assert {
    condition     = startswith(output.user_data, "#cloud-config\n")
    error_message = "The user-data must start with the #cloud-config header."
  }

  assert {
    condition     = can(yamldecode(output.user_data).write_files) && can(yamldecode(output.user_data).runcmd)
    error_message = "The user-data must be YAML with write_files and runcmd."
  }

  assert {
    condition     = yamldecode(output.user_data).hostname == "runner-a"
    error_message = "The host must be named as given, since its slots register under that name."
  }

  assert {
    condition     = length(output.user_data) < 32768
    error_message = "Hetzner's limit on user-data is 32 KiB."
  }
}

run "pins_the_version_of_both_collections" {
  command = plan

  assert {
    condition = (
      length(yamldecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/requirements.yml"][0]).collections) == 2
      && alltrue([for c in yamldecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/requirements.yml"][0]).collections : c.version == "0.140.0" && c.type == "git"])
    )
    error_message = "Both collections must be installed from git at the given Plexus version."
  }

  assert {
    condition = toset([for c in yamldecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/requirements.yml"][0]).collections : c.name]) == toset([
      "https://github.com/plexus-ms/tooling.git#/ansible/host/",
      "https://github.com/plexus-ms/tooling.git#/ansible/ci/",
    ])
    error_message = "The collections are plexus.host and plexus.ci, from the repo's git source."
  }
}

run "names_the_slots_as_given" {
  command = plan

  assert {
    condition     = jsonencode(jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).actions_runners_slots) == jsonencode(var.slots)
    error_message = "The values file must carry the slots by kind, each with its count and memory."
  }

  assert {
    condition     = jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).ci_owner == "acme"
    error_message = "The values file must name the owner."
  }

  assert {
    condition     = jsonencode(jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).iam_admins) == jsonencode(var.iam_admins)
    error_message = "The values file must carry the admins with their keys."
  }

  # A flag must be a boolean: the playbook refuses a string.
  assert {
    condition     = jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).turbo_cache_overlay == false
    error_message = "turbo_cache_overlay must be given as a boolean."
  }
}

run "serves_the_caches_on_the_overlay" {
  command = plan

  variables {
    turbo_cache_overlay = true
  }

  assert {
    condition     = jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).turbo_cache_overlay == true
    error_message = "turbo_cache_overlay must be the boolean true."
  }
}

# A host that leaves the Connect server off is the host that exists today: a
# changed user-data replaces the machine, so its text is held byte for byte
# (the hash is of the text as it was before the variable existed).
run "leaves_the_text_of_a_host_without_connect_as_it_was" {
  command = plan

  assert {
    condition     = nonsensitive(sha256(output.user_data)) == "f7d497a15b34bca2e302326db206b044efc5d0abe39fbe90d62657588326e19f"
    error_message = "The user-data of a host with the Connect server off must not change by a byte, or taking a version replaces it."
  }

  assert {
    condition     = !contains(keys(jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0])), "actions_runners_connect")
    error_message = "With the Connect server off the values file must leave the role's default alone."
  }
}

run "turns_the_connect_server_on_as_a_boolean" {
  command = plan

  variables {
    connect_server = true
  }

  assert {
    condition     = jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).actions_runners_connect == true
    error_message = "actions_runners_connect must be the boolean true: the playbook refuses a string."
  }

  assert {
    condition     = output.user_data != run.is_cloud_config.user_data
    error_message = "Turning the Connect server on must reach the user-data."
  }
}

# The credentials and the access token are read from the host's vault by the
# playbook: the user-data carries the one token and nothing of Connect's.
run "carries_no_credential_of_the_connect_server" {
  command = plan

  variables {
    connect_server = true
  }

  assert {
    condition     = [for f in yamldecode(output.user_data).write_files : f.path if strcontains(f.content, var.op_service_account_token)] == ["/etc/plexus-ci/token.env"]
    error_message = "The token must still be in token.env and in no other file."
  }

  assert {
    condition     = !strcontains(output.user_data, "op://") && !strcontains(output.user_data, "1password-credentials") && !strcontains(output.user_data, "OP_CONNECT")
    error_message = "No pointer, credentials file or Connect token belongs in the user-data."
  }
}

run "names_the_overlays_management_server_only_when_given" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0])), "netbird_management_url")
    error_message = "Without a management server the values file must leave the role's default alone."
  }
}

run "passes_the_overlays_management_server" {
  command = plan

  variables {
    overlay_management_url = "https://netbird.example.org:443"
  }

  assert {
    condition     = jsondecode([for f in yamldecode(output.user_data).write_files : f.content if f.path == "/etc/plexus-ci/values.yml"][0]).netbird_management_url == "https://netbird.example.org:443"
    error_message = "The management server must reach the playbook as netbird_management_url."
  }
}

run "keeps_the_token_in_one_file_and_out_of_the_commands" {
  command = plan

  assert {
    condition     = [for f in yamldecode(output.user_data).write_files : f.path if strcontains(f.content, var.op_service_account_token)] == ["/etc/plexus-ci/token.env"]
    error_message = "The token must be in token.env and in no other file."
  }

  assert {
    condition = (
      [for f in yamldecode(output.user_data).write_files : f.permissions if f.path == "/etc/plexus-ci/token.env"] == ["0600"]
      && [for f in yamldecode(output.user_data).write_files : f.owner if f.path == "/etc/plexus-ci/token.env"] == ["root:root"]
    )
    error_message = "token.env must be readable by root alone."
  }

  assert {
    condition     = !strcontains(jsonencode(yamldecode(output.user_data).runcmd), var.op_service_account_token)
    error_message = "The token must not be on a command line."
  }

  assert {
    condition     = !strcontains(output.user_data, "op://")
    error_message = "The playbook reads its vault itself: no pointer belongs in the user-data."
  }
}

run "runs_the_playbook_with_the_values_file" {
  command = plan

  assert {
    condition     = strcontains(join(" ", flatten(yamldecode(output.user_data).runcmd)), "ansible-playbook plexus.ci.playbook -e @/etc/plexus-ci/values.yml")
    error_message = "The run must be the playbook with the values file, as the playbook's header says."
  }

  assert {
    condition     = strcontains(join(" ", flatten(yamldecode(output.user_data).runcmd)), "/etc/plexus-ci/requirements.yml")
    error_message = "The collections must be installed before the playbook runs."
  }
}

run "is_the_same_text_for_the_same_variables" {
  command = plan

  variables {
    # The same variables, the keys of the maps and the order of the admins unchanged.
    name = "runner-a"
  }

  assert {
    condition     = output.user_data == run.is_cloud_config.user_data
    error_message = "The same variables must give the same user-data, or a plan replaces the machine."
  }
}

run "differs_when_the_version_differs" {
  command = plan

  variables {
    plexus_version = "0.141.0"
  }

  assert {
    condition     = output.user_data != run.is_cloud_config.user_data
    error_message = "A new version must reach the user-data."
  }
}

run "refuses_a_kind_other_than_repo_and_delivery" {
  command = plan

  variables {
    slots = { small = { count = 1, memory = "2g" } }
  }

  expect_failures = [var.slots]
}

run "refuses_a_negative_count" {
  command = plan

  variables {
    slots = { repo = { count = -1, memory = "8g" } }
  }

  expect_failures = [var.slots]
}

run "refuses_a_count_that_is_not_whole" {
  command = plan

  variables {
    slots = { repo = { count = 1.5, memory = "8g" } }
  }

  expect_failures = [var.slots]
}

run "refuses_a_memory_cap_docker_cannot_read" {
  command = plan

  variables {
    slots = { repo = { count = 1, memory = "eight gigabytes" } }
  }

  expect_failures = [var.slots]
}

run "refuses_no_admin" {
  command = plan

  variables {
    iam_admins = []
  }

  expect_failures = [var.iam_admins]
}

run "refuses_an_admin_without_a_key" {
  command = plan

  variables {
    iam_admins = [{ name = "alice", ssh_keys = [] }]
  }

  expect_failures = [var.iam_admins]
}

run "refuses_a_version_that_is_not_a_plain_semver" {
  command = plan

  variables {
    plexus_version = "v0.140.0"
  }

  expect_failures = [var.plexus_version]
}

run "refuses_a_name_that_is_no_hostname" {
  command = plan

  variables {
    name = "Runner_A"
  }

  expect_failures = [var.name]
}

run "refuses_a_token_that_would_break_a_shell_line" {
  command = plan

  variables {
    op_service_account_token = "ops with spaces'; rm -rf /"
  }

  expect_failures = [var.op_service_account_token]
}

# The playbook installs the vault's CLI itself, after the jobs' user exists:
# the user-data installs only what it needs to run the playbook, and holds
# no repository, key or group of the vault's CLI.
run "installs_only_what_the_playbook_needs_to_run" {
  command = plan

  assert {
    condition     = toset(yamldecode(output.user_data).packages) == toset(["ansible-core", "git"])
    error_message = "The user-data installs ansible-core and git and nothing else."
  }

  assert {
    condition     = !can(yamldecode(output.user_data).apt) && !can(yamldecode(output.user_data).bootcmd) && !strcontains(output.user_data, "1password")
    error_message = "The vault's CLI, its repository and its group are the playbook's, not the user-data's."
  }
}

run "keeps_the_values_file_to_root_and_installs_collections_where_ansible_looks" {
  command = plan

  assert {
    condition = (
      [for f in yamldecode(output.user_data).write_files : f.permissions if f.path == "/etc/plexus-ci/values.yml"] == ["0600"]
      && [for f in yamldecode(output.user_data).write_files : f.owner if f.path == "/etc/plexus-ci/values.yml"] == ["root:root"]
    )
    error_message = "values.yml carries the admins' names: root-only."
  }

  assert {
    condition     = strcontains(join(" ", flatten(yamldecode(output.user_data).runcmd)), "-p /usr/share/ansible/collections")
    error_message = "The collections must go where ansible-core looks for system-wide collections."
  }
}

run "marks_the_token_sensitive" {
  command = plan

  assert {
    condition     = issensitive(var.op_service_account_token) && issensitive(output.user_data)
    error_message = "The token's variable and the output that holds it are sensitive."
  }
}

run "refuses_an_owner_that_is_no_organisation" {
  command = plan

  variables {
    owner = "-not_an_org"
  }

  expect_failures = [var.owner]
}

# A function whose value changes from one plan to the next would give a new
# text, and so a new machine, with nothing else changed.
run "uses_nothing_that_changes_between_plans" {
  command = plan

  assert {
    condition     = output.user_data != "" && !anytrue([for f in fileset(".", "**/*.{tf,tftpl}") : can(regex("(timestamp|uuid|bcrypt|rsadecrypt)\\s*\\(", endswith(f, ".tf") ? replace(file(f), "/(?m)^\\s*(#|//).*$/", "") : file(f)))])
    error_message = "The module's files use a function whose value changes between plans."
  }
}
