# Negative control for the removal check: the same plan with NOTHING dropped must pass.
# Run through scripts/check/terraform-selection-removal.sh, which asserts the failure.
mock_provider "google" {}
variables {
  project_id  = "test-project"
  environment = "dev"
  mcp_images = {
    "dbm-mcp" = "r/a@sha256:aa", "dv360-mcp" = "r/a@sha256:aa", "ttd-mcp" = "r/a@sha256:aa", "gads-mcp" = "r/a@sha256:aa", "meta-mcp" = "r/a@sha256:aa", "linkedin-mcp" = "r/a@sha256:aa", "tiktok-mcp" = "r/a@sha256:aa", "cm360-mcp" = "r/a@sha256:aa", "snapchat-mcp" = "r/a@sha256:aa", "sa360-mcp" = "r/a@sha256:aa", "pinterest-mcp" = "r/a@sha256:aa", "amazon-dsp-mcp" = "r/a@sha256:aa", "msads-mcp" = "r/a@sha256:aa"
  }
  enable_required_apis         = false
  enable_governance_jti_store  = true
  governance_token_secret_name = "governance-decision-token-secret"
}
run "deployed_fleet" {
  command = apply
}
run "drop_one_connector" {
  command = plan
  variables {
    connector_selection = ["dbm-mcp", "meta-mcp", "dv360-mcp", "ttd-mcp", "gads-mcp", "linkedin-mcp", "tiktok-mcp", "cm360-mcp", "snapchat-mcp", "sa360-mcp", "pinterest-mcp", "amazon-dsp-mcp", "msads-mcp"]
  }
}
