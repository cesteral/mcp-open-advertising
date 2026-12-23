# Local, no-cloud checks of the connector selection. The google provider is
# mocked, so nothing here reaches GCP and nothing needs credentials.
#   cd terraform && terraform init -backend=false && terraform test
#
# What they pin:
#   - connector_selection = null (the development default) plans the same
#     for_each keys, hence the same resource addresses, as before the variable
#     existed (the expected list below is what main produced).
#   - an explicit selection plans exactly those connectors, and the same
#     addresses for the ones it keeps.
#   - production refuses a null selection, unknown names and duplicates.
# Removal protection (prevent_destroy) needs state and is checked by
# scripts/check/terraform-selection-removal.sh, which applies against the mock.

mock_provider "google" {}

variables {
  project_id  = "test-project"
  environment = "dev"
  mcp_images = {
    "dbm-mcp"        = "r/dbm-mcp@sha256:aa"
    "dv360-mcp"      = "r/dv360-mcp@sha256:aa"
    "ttd-mcp"        = "r/ttd-mcp@sha256:aa"
    "gads-mcp"       = "r/gads-mcp@sha256:aa"
    "meta-mcp"       = "r/meta-mcp@sha256:aa"
    "linkedin-mcp"   = "r/linkedin-mcp@sha256:aa"
    "tiktok-mcp"     = "r/tiktok-mcp@sha256:aa"
    "cm360-mcp"      = "r/cm360-mcp@sha256:aa"
    "snapchat-mcp"   = "r/snapchat-mcp@sha256:aa"
    "sa360-mcp"      = "r/sa360-mcp@sha256:aa"
    "pinterest-mcp"  = "r/pinterest-mcp@sha256:aa"
    "amazon-dsp-mcp" = "r/amazon-dsp-mcp@sha256:aa"
    "msads-mcp"      = "r/msads-mcp@sha256:aa"
  }
  enable_required_apis         = false
  enable_governance_jti_store  = true
  governance_token_secret_name = "governance-decision-token-secret"
}

run "dev_default_keeps_every_stable_connector" {
  command = plan

  assert {
    condition = toset(keys(module.mcp_service)) == toset([
      "amazon-dsp-mcp", "cm360-mcp", "dbm-mcp", "dv360-mcp", "gads-mcp", "linkedin-mcp", "meta-mcp",
      "msads-mcp", "pinterest-mcp", "sa360-mcp", "snapchat-mcp", "tiktok-mcp", "ttd-mcp",
    ])
    error_message = "connector_selection = null must plan one service per stable server, keyed by package name"
  }
  assert {
    condition     = length(keys(output.service_urls)) == 13
    error_message = "service_urls must list the whole development fleet"
  }
}

run "explicit_selection_plans_only_those" {
  command = plan

  variables {
    connector_selection = ["meta-mcp", "ttd-mcp"]
  }

  assert {
    condition     = toset(keys(module.mcp_service)) == toset(["meta-mcp", "ttd-mcp"])
    error_message = "only the selected connectors get a service, under the same keys as the full fleet"
  }
  assert {
    condition     = toset(keys(output.service_urls)) == toset(["meta-mcp", "ttd-mcp"])
    error_message = "service_urls lists only the selected connectors"
  }
}

run "selecting_every_connector_equals_null" {
  command = plan

  variables {
    connector_selection = [
      "amazon-dsp-mcp", "cm360-mcp", "dbm-mcp", "dv360-mcp", "gads-mcp", "linkedin-mcp", "meta-mcp",
      "msads-mcp", "pinterest-mcp", "sa360-mcp", "snapchat-mcp", "tiktok-mcp", "ttd-mcp",
    ]
  }

  assert {
    condition = toset(keys(module.mcp_service)) == toset([
      "amazon-dsp-mcp", "cm360-mcp", "dbm-mcp", "dv360-mcp", "gads-mcp", "linkedin-mcp", "meta-mcp",
      "msads-mcp", "pinterest-mcp", "sa360-mcp", "snapchat-mcp", "tiktok-mcp", "ttd-mcp",
    ])
    error_message = "naming every stable connector must plan the same fleet as null"
  }
}

run "empty_selection_plans_no_connector" {
  command = plan

  variables {
    connector_selection         = []
    enable_governance_jti_store = false
  }

  assert {
    condition     = length(keys(module.mcp_service)) == 0
    error_message = "[] provisions no connector"
  }
}

run "prod_refuses_a_missing_selection" {
  command = plan

  variables {
    environment = "prod"
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "prod_accepts_an_explicit_selection" {
  command = plan

  variables {
    environment         = "prod"
    connector_selection = ["meta-mcp"]
  }

  assert {
    condition     = toset(keys(module.mcp_service)) == toset(["meta-mcp"])
    error_message = "prod plans only what it selects"
  }
}

run "unknown_connector_is_refused_not_dropped" {
  command = plan

  variables {
    connector_selection = ["meta-mcp", "metta-mcp"]
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "duplicate_connector_is_refused" {
  command = plan

  variables {
    connector_selection = ["meta-mcp", "meta-mcp"]
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "override_for_an_unselected_connector_is_refused" {
  command = plan

  variables {
    connector_selection = ["meta-mcp"]
    service_resource_overrides = {
      "ttd-mcp" = { min_instances = 1 }
    }
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "token_mode_override_for_an_unselected_connector_is_refused" {
  command = plan

  variables {
    connector_selection             = ["meta-mcp"]
    governance_token_mode_overrides = { "ttd-mcp" = "warn" }
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "auth_mode_override_for_an_unselected_connector_is_refused" {
  command = plan

  variables {
    connector_selection         = ["meta-mcp"]
    service_auth_mode_overrides = { "ttd-mcp" = "none" }
  }

  expect_failures = [terraform_data.connector_selection_valid]
}

run "per_service_cpu_allocation_override_plans" {
  command = plan

  variables {
    connector_selection = ["meta-mcp", "ttd-mcp"]
    service_resource_overrides = {
      "ttd-mcp" = { min_instances = 1, cpu_always_allocated = true, memory_limit = "1Gi" }
    }
  }

  assert {
    condition     = toset(keys(module.mcp_service)) == toset(["meta-mcp", "ttd-mcp"])
    error_message = "an override must not change which connectors are planned"
  }
  assert {
    condition     = local.mcp_service_inputs["ttd-mcp"].resources.cpu_always_allocated == true && local.mcp_service_inputs["ttd-mcp"].resources.memory_limit == "1Gi" && local.mcp_service_inputs["ttd-mcp"].resources.min_instances == 1
    error_message = "the per-service override must reach that connector"
  }
  assert {
    condition     = local.mcp_service_inputs["meta-mcp"].resources.cpu_always_allocated == false && local.mcp_service_inputs["meta-mcp"].resources.min_instances == 0 && local.mcp_service_inputs["meta-mcp"].resources.memory_limit == "512Mi"
    error_message = "a connector without an override keeps the scale-to-zero fleet values"
  }
}

run "prod_example_posture_plans_with_no_connector" {
  command = plan

  variables {
    environment                 = "prod"
    connector_selection         = []
    create_vpc                  = false
    enable_governance_jti_store = false
    min_instances               = 0
    cpu_limit                   = "1"
    memory_limit                = "512Mi"
    cpu_always_allocated        = false
    startup_cpu_boost           = true
  }

  assert {
    condition     = length(keys(module.mcp_service)) == 0
    error_message = "production with no selected connector plans no service"
  }
}

run "selected_connector_under_enforce_needs_the_jti_store" {
  command = plan

  variables {
    connector_selection         = ["meta-mcp"]
    enable_governance_jti_store = false
  }

  expect_failures = [terraform_data.governance_enforce_requires_jti_store]
}

run "fleet_instance_cap_survives_an_override" {
  command = plan

  variables {
    connector_selection = ["meta-mcp"]
    max_instances       = 10
    service_resource_overrides = {
      "meta-mcp" = { max_instances = 5 }
    }
  }

  assert {
    condition     = local.mcp_service_inputs["meta-mcp"].resources.max_instances == 1
    error_message = "no tfvars value or override may raise max_instances above fleet_max_instances_cap (1)"
  }
}
