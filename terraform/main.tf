# Root Terraform configuration for Cesteral MCP Servers

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.45"
    }
  }

  backend "gcs" {}
}

provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_project" "project" {
  project_id = var.project_id
}

# Service APIs the stack depends on. Mirrors scripts/init-gcp-project.sh's
# runtime subset so a fresh project can be applied without running the init
# script's enable loop first (the init script remains the bootstrap for the
# state bucket, deployer SA, and build-time APIs). serviceusage.googleapis.com
# and cloudresourcemanager.googleapis.com themselves cannot be self-enabled
# here — they must already be on for terraform to talk to the project at all.
locals {
  base_required_apis = [
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "vpcaccess.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "cloudtrace.googleapis.com",
    "storage-api.googleapis.com",
    "iam.googleapis.com",
  ]

  # Firestore backs the governance jti store and the TikTok app-wide quota store,
  # and is enabled only when one of them is provisioned — it is not needed by the
  # fleet otherwise. Conditional rather than unconditional so a deployment that
  # uses neither does not carry an API (and its default database) it has no use for.
  # Workload Identity Federation for the scheduled drift check needs the STS
  # token-exchange endpoint and the SA-impersonation API. Conditional for the
  # same reason as firestore: a deployment that never federates should not carry
  # them. Without sts.googleapis.com the pool and provider apply cleanly and
  # then every token exchange fails at run time — a bootstrap that looks
  # complete but is not.
  required_apis = concat(
    local.base_required_apis,
    var.enable_governance_jti_store || var.enable_tiktok_app_quota_store ? ["firestore.googleapis.com"] : [],
    var.enable_drift_check_reader ? ["sts.googleapis.com", "iamcredentials.googleapis.com"] : []
  )
}

resource "google_project_service" "required" {
  for_each = var.enable_required_apis ? toset(local.required_apis) : toset([])

  project = var.project_id
  service = each.value

  # Never disable a shared API on stack destroy — other infrastructure in the
  # project may rely on it.
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "container_repo" {
  project       = var.project_id
  location      = var.region
  repository_id = var.artifact_registry_repo_name
  format        = "DOCKER"
  description   = "Container images for Cesteral MCP servers"

  labels = {
    application = "cesteral"
    environment = var.environment
    managed_by  = "terraform"
  }

  cleanup_policies {
    id     = "keep-tagged-images"
    action = "KEEP"

    most_recent_versions {
      keep_count = 10
    }
  }

  cleanup_policies {
    id     = "delete-stale-untagged"
    action = "DELETE"

    condition {
      tag_state  = "UNTAGGED"
      older_than = "604800s"
    }
  }
}

resource "google_storage_bucket" "gcs_persistence" {
  count    = var.enable_gcs_persistence ? 1 : 0
  name     = var.gcs_bucket_name
  location = var.region
  project  = var.project_id

  uniform_bucket_level_access = true

  labels = {
    application = "cesteral"
    environment = var.environment
    managed_by  = "terraform"
  }

  # Interaction logs hold tool-call parameters and upstream error bodies, which
  # can include free text supplied by end users, so they are treated as personal
  # data. The age-based delete bounds how long a record is kept: 28 days leaves
  # room for lifecycle lag, which Cloud Storage gives no deadline for.
  lifecycle_rule {
    condition { age = 28 }
    action { type = "Delete" }
  }

  # Cloud Storage soft-deletes by default, keeping a deleted object restorable
  # for 7 more days, which would take the real retention past the bound above.
  # 0 turns soft delete off: a delete is final.
  soft_delete_policy {
    retention_duration_seconds = 0
  }
}

# Report-CSV spill bucket. Populated by the shared spillCsvToGcs helper
# whenever REPORT_SPILL_BUCKET is set and a downloaded report exceeds the
# byte/row threshold. Objects are expected to be ephemeral — the
# 1-day lifecycle rule is the primary cost control; per-session cleanup
# hooks (packages/shared/src/utils/reporting/report-spill.ts#deleteSpilledObjectsForSession)
# best-effort delete objects sooner.
resource "google_storage_bucket" "report_spill" {
  count    = var.enable_report_spill ? 1 : 0
  name     = var.report_spill_bucket_name
  location = var.region
  project  = var.project_id

  uniform_bucket_level_access = true

  labels = {
    application = "cesteral"
    environment = var.environment
    managed_by  = "terraform"
    purpose     = "report-csv-spill"
  }

  lifecycle_rule {
    condition { age = 1 }
    action { type = "Delete" }
  }

  # Without this, the default 7-day soft delete would keep every expired or
  # session-swept report restorable for a further week.
  soft_delete_policy {
    retention_duration_seconds = 0
  }
}

# ---------------------------------------------------------------------------
# Governance decision-token replay protection (jti store)
# ---------------------------------------------------------------------------
# Backing store for `FirestoreJtiStore` (packages/shared/src/governance/jti-store.ts).
#
# Why Firestore and not a bucket or memory (issue #167, sibling of #166): the
# consume-once guarantee has to hold ACROSS Cloud Run instances. `doc(jti).create()`
# is an atomic create-if-absent, so a replayed decision token routed to a second
# instance rejects with ALREADY_EXISTS instead of being accepted as fresh and
# double-executing a money-moving write. An in-memory store only blocks replays
# that happen to land on the same instance.
#
# Enable together with GOVERNANCE_JTI_STORE=firestore on the service revisions; the
# server refuses to boot under `enforce` if the env declares firestore and the
# distributed store is not actually reachable.
#
# This resource is the database named governance_jti_database_name ("(default)"),
# so it is also created when only the TikTok quota store asks for that database:
# two resources for one database would conflict the day both features are on.
resource "google_firestore_database" "governance" {
  count = var.enable_governance_jti_store || local.tiktok_app_quota_shares_governance_db ? 1 : 0

  project     = var.project_id
  name        = var.governance_jti_database_name
  location_id = var.governance_jti_location
  type        = "FIRESTORE_NATIVE"

  # The jti collection is pure replay-protection bookkeeping — every document is
  # reconstructible-by-absence and expires within minutes. Point-in-time recovery
  # would bill for retention of data whose whole purpose is to be forgotten.
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_DISABLED"
  delete_protection_state           = var.environment == "prod" ? "DELETE_PROTECTION_ENABLED" : "DELETE_PROTECTION_DISABLED"

  # `firestore.googleapis.com` is only in `required_apis` when this feature is
  # enabled, and API enablement is not implicit in the resource graph. Without
  # this edge, `terraform apply` races the enablement and fails with "Cloud
  # Firestore API has not been used in project ... before or it is disabled" —
  # which `terraform plan` cannot surface, because plan does not check API state.
  # Verified against a project where the API was off.
  depends_on = [google_project_service.required]
}

# TTL policy — the storage-cost control, NOT the correctness mechanism.
# Correctness is the atomic create above; this only reclaims consumed entries.
#
# It must target a Timestamp-typed field: Firestore TTL policies ignore fields of
# any other type, silently. `FirestoreJtiStore` writes `expiresAt` as a `Date`
# (stored as a Timestamp) precisely so this policy can act on it — it previously
# wrote an ISO string, which would have left this collection growing forever with
# a policy that appeared to be configured correctly.
resource "google_firestore_field" "governance_jti_ttl" {
  count = var.enable_governance_jti_store ? 1 : 0

  project    = var.project_id
  database   = google_firestore_database.governance[0].name
  collection = var.governance_jti_collection
  field      = "expiresAt"

  ttl_config {}

  # Leave indexing untouched: this field is only read by the TTL sweeper, never
  # queried, so the default single-field indexes are unnecessary write cost.
  index_config {}
}

# ---------------------------------------------------------------------------
# TikTok app-wide quota store (#503)
# ---------------------------------------------------------------------------
# Backing store for `FirestoreTikTokAppQuotaStore`
# (packages/tiktok-mcp/src/services/tiktok/app-quota/quota-store.ts).
#
# TikTok counts its rate limits per developer app and per endpoint, shared by
# every tenant. The in-process store (`memory`, the code default) is exact only
# while one process serves the app; Cloud Run overlaps old and new revisions
# during a rollout, and the fleet's one-instance cap goes away with stateless
# MCP (#243). With `firestore`, every instance and revision reads, decides and
# writes one document per (app, endpoint) bucket in a transaction.
#
# Enabling this sets TIKTOK_APP_QUOTA_STORE=firestore on tiktok-mcp only and
# grants its runtime service account roles/datastore.user. A Firestore error
# refuses the TikTok request rather than send it uncounted, so this adds a
# dependency to every TikTok call. Environments that share one TikTok app also
# share its quota: give each environment its own app.
locals {
  tiktok_app_quota_shares_governance_db = var.enable_tiktok_app_quota_store && var.tiktok_app_quota_database_name == var.governance_jti_database_name

  # The env the code reads (packages/tiktok-mcp/src/config/index.ts). The
  # database id is set only for a named database: unset means the default one.
  tiktok_app_quota_env = var.enable_tiktok_app_quota_store ? merge(
    {
      TIKTOK_APP_QUOTA_STORE                = "firestore"
      TIKTOK_APP_QUOTA_FIRESTORE_COLLECTION = var.tiktok_app_quota_collection
    },
    var.tiktok_app_quota_database_name == "(default)" ? {} : {
      TIKTOK_APP_QUOTA_FIRESTORE_DATABASE = var.tiktok_app_quota_database_name
    }
  ) : {}
}

# Only when the quota store asks for a database other than the governance one.
resource "google_firestore_database" "tiktok_app_quota" {
  count = var.enable_tiktok_app_quota_store && !local.tiktok_app_quota_shares_governance_db ? 1 : 0

  project     = var.project_id
  name        = var.tiktok_app_quota_database_name
  location_id = coalesce(var.tiktok_app_quota_location, var.governance_jti_location)
  type        = "FIRESTORE_NATIVE"

  # Counters for the current second, minute and day: nothing worth restoring.
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_DISABLED"
  delete_protection_state           = var.environment == "prod" ? "DELETE_PROTECTION_ENABLED" : "DELETE_PROTECTION_DISABLED"

  # Same reason as the governance database: API enablement is not in the graph.
  depends_on = [google_project_service.required]
}

# TTL policy on the bucket documents' `expiresAt`, which the store writes as a
# `Date` (a Timestamp) two days after a bucket's last write. Storage-cost control
# only: the store's correctness does not depend on it.
resource "google_firestore_field" "tiktok_app_quota_ttl" {
  count = var.enable_tiktok_app_quota_store ? 1 : 0

  project    = var.project_id
  database   = local.tiktok_app_quota_shares_governance_db ? google_firestore_database.governance[0].name : google_firestore_database.tiktok_app_quota[0].name
  collection = var.tiktok_app_quota_collection
  field      = "expiresAt"

  ttl_config {}

  # Documents are read by id, never queried, so no single-field indexes.
  index_config {}

  lifecycle {
    # Two stores in one collection would read each other's documents.
    precondition {
      condition     = !(local.tiktok_app_quota_shares_governance_db && var.enable_governance_jti_store && var.tiktok_app_quota_collection == var.governance_jti_collection)
      error_message = "tiktok_app_quota_collection must differ from governance_jti_collection when both stores use the same Firestore database."
    }
  }
}

module "networking" {
  source = "./modules/networking"

  project_id  = var.project_id
  region      = var.region
  environment = var.environment

  enable_vpc_egress                   = var.enable_vpc_egress
  create_vpc                          = var.create_vpc
  existing_vpc_name                   = var.existing_vpc_name
  existing_subnet_name                = var.existing_subnet_name
  serverless_subnet_cidr              = var.serverless_subnet_cidr
  connector_machine_type              = var.connector_machine_type
  connector_min_instances             = var.connector_min_instances
  connector_max_instances             = var.connector_max_instances
  connector_min_throughput            = var.connector_min_throughput
  connector_max_throughput            = var.connector_max_throughput
  enable_nat_logging                  = var.enable_nat_logging
  nat_log_filter                      = var.nat_log_filter
  nat_min_ports_per_vm                = var.nat_min_ports_per_vm
  enable_endpoint_independent_mapping = var.enable_endpoint_independent_mapping
}

# ── MCP services ─────────────────────────────────────────────────────────────
# One Cloud Run service per stable server in registry.json, so promoting a
# server there adds it here. Experimental servers (registry `status`) are
# built and tested in CI but never deployed. Each service's inputs are computed once in
# local.mcp_service_inputs; the expressions are the ones the per-server module
# blocks used before the move to for_each (see moved.tf).

locals {
  # A missing status is an "Unsupported attribute" error, and an unknown one
  # fails the tobool() conversion with a message naming it, so a typo can never
  # quietly drop (and so destroy) a live service.
  stable_service_names = [for s in jsondecode(file("${path.module}/../registry.json")).servers : s.package if(contains(["experimental", "stable"], s.status) ? s.status == "stable" : tobool("registry.json: ${s.package} has unknown status \"${s.status}\"; use experimental or stable"))]

  # The connectors this environment runs. null means every stable server (the
  # development fleet; its for_each keys, and so every resource address, are
  # exactly what they were before the selection existed). A list keeps only its
  # names that are stable servers: an unknown name is dropped here and refused by
  # the precondition on terraform_data.connector_selection_valid below, so a typo
  # can neither plan a service nor go unnoticed.
  fleet_service_names = var.connector_selection == null ? local.stable_service_names : [for n in distinct(var.connector_selection) : n if contains(local.stable_service_names, n)]

  # Names in any per-connector override map that the selection does not run.
  unselected_override_names = distinct(concat(
    [for n in keys(var.service_resource_overrides) : n if !contains(local.fleet_service_names, n)],
    [for n in keys(var.governance_token_mode_overrides) : n if !contains(local.fleet_service_names, n)],
    [for n in keys(var.service_auth_mode_overrides) : n if !contains(local.fleet_service_names, n)],
  ))

  # Fleet-wide instance cap: max 1 per MCP service. Session state is held
  # per instance and a client that loses its session recovers only by
  # re-initializing, which can land on a different instance, so scale-out breaks
  # sessions. Applied with min() so no tfvars value or per-service override can
  # raise it. No Cloud Run session_affinity and no shared store, by decision.
  # Exit condition: stateless MCP (cesteral/cesteral-mcp-servers#243) ships;
  # then delete this cap and restore the former max of 10.
  fleet_max_instances_cap = 1

  service_defaults = {
    min_instances        = var.min_instances
    max_instances        = var.max_instances
    cpu_limit            = var.cpu_limit
    memory_limit         = var.memory_limit
    cpu_always_allocated = var.cpu_always_allocated
  }

  empty_service_override = {
    min_instances        = null
    max_instances        = null
    cpu_limit            = null
    memory_limit         = null
    cpu_always_allocated = null
  }

  # Default MCP_AUTH_MODE per service; must be one of the server's registry
  # auth.modes (scripts/lib/fleet-inventory.test.mjs checks it).
  service_auth_defaults = {
    "dbm-mcp"        = "google-headers"
    "dv360-mcp"      = "google-headers"
    "ttd-mcp"        = "ttd-token"
    "gads-mcp"       = "gads-headers"
    "meta-mcp"       = "meta-bearer"
    "linkedin-mcp"   = "linkedin-bearer"
    "tiktok-mcp"     = "tiktok-bearer"
    "cm360-mcp"      = "google-headers"
    "sa360-mcp"      = "sa360-headers"
    "pinterest-mcp"  = "pinterest-bearer"
    "snapchat-mcp"   = "snapchat-bearer"
    "amazon-dsp-mcp" = "amazon-dsp-bearer"
    "msads-mcp"      = "msads-bearer"
  }

  mcp_service_inputs = {
    for name in local.fleet_service_names : name => {
      image           = var.mcp_images[name]
      secret_env_vars = var.mcp_secret_env_vars[name]
      secret_names    = distinct(values({ for k, v in var.mcp_secret_env_vars[name] : k => v.secret_name }))
      resources       = merge(merge(local.service_defaults, { for k, v in lookup(var.service_resource_overrides, name, local.empty_service_override) : k => v if v != null }), { max_instances = min(local.fleet_max_instances_cap, coalesce(try(lookup(var.service_resource_overrides, name, local.empty_service_override).max_instances, null), var.max_instances)) })
      auth_mode       = lookup(var.service_auth_mode_overrides, name, local.service_auth_defaults[name])
    }
  }
}

module "mcp_service" {
  for_each = local.mcp_service_inputs

  source = "./modules/mcp-service"

  service_name                          = each.key
  container_image                       = each.value.image
  project_id                            = var.project_id
  region                                = var.region
  environment                           = var.environment
  min_instances                         = each.value.resources.min_instances
  max_instances                         = each.value.resources.max_instances
  cpu_limit                             = each.value.resources.cpu_limit
  memory_limit                          = each.value.resources.memory_limit
  cpu_always_allocated                  = each.value.resources.cpu_always_allocated
  startup_cpu_boost                     = var.startup_cpu_boost
  allow_unauthenticated                 = var.allow_unauthenticated
  authorized_invokers                   = var.authorized_invokers
  vpc_connector_name                    = module.networking.vpc_connector_id
  mcp_auth_mode                         = each.value.auth_mode
  log_level                             = var.log_level
  governance_token_mode                 = lookup(var.governance_token_mode_overrides, each.key, var.governance_token_mode)
  governance_token_secret_name          = var.governance_token_secret_name
  governance_token_secret_previous_name = var.governance_token_secret_previous_name
  governance_token_enforce_contracts    = var.governance_token_enforce_contracts
  governance_jti_store_enabled          = var.enable_governance_jti_store
  governance_jti_collection             = var.governance_jti_collection
  firestore_access_enabled              = each.key == "tiktok-mcp" && var.enable_tiktok_app_quota_store
  plain_env_vars                        = each.key == "tiktok-mcp" ? local.tiktok_app_quota_env : {}
  request_state_secret_name             = var.request_state_secret_name
  enable_gcs_persistence                = var.enable_gcs_persistence
  gcs_bucket_name                       = var.gcs_bucket_name
  secret_names                          = each.value.secret_names
  secret_env_vars                       = each.value.secret_env_vars
  custom_audiences                      = local.fleet_custom_audiences

  depends_on = [module.networking, google_storage_bucket.gcs_persistence, google_project_service.required]
}

module "monitoring" {
  source = "./modules/monitoring"

  project_id  = var.project_id
  region      = var.region
  environment = var.environment

  services = [for name in local.fleet_service_names : { name = name, url = module.mcp_service[name].cloud_run_service_url }]

  notification_channels    = var.monitoring_notification_channels
  notification_email       = var.monitoring_notification_email
  error_rate_threshold     = var.monitoring_error_rate_threshold
  latency_p99_threshold_ms = var.monitoring_latency_p99_threshold_ms
  uptime_check_period      = var.monitoring_uptime_check_period

  # Probe the caller-facing path too, not just each service's own Cloud Run URL.
  # Empty when the shared LB is disabled, which drops those checks entirely.
  fleet_domain = var.enable_fleet_lb ? var.fleet_domain : ""

  # An uptime checker is anonymous, so it sees the auth posture rather than
  # `/health`. Under the normal locked posture that is a 403, and asserting 200
  # would fail permanently while testing the wrong property.
  expected_health_status = var.allow_unauthenticated ? 200 : 403
}

# ── Fleet load balancer (custom domain) ──────────────────────────────────────
# Serves every MCP server under one host: https://<fleet_domain>/<platform>/mcp.
# The per-service path prefix is the service name minus the "-mcp" suffix,
# matching the platform slugs the Cesteral Intelligence connection templates
# already use. Tokens minted for https://<fleet_domain> are accepted by every
# service via custom_audiences (local.fleet_custom_audiences, wired into every
# mcp-service module call).

locals {
  fleet_services = {
    for name in local.fleet_service_names : name => {
      path_prefix = trimsuffix(name, "-mcp")
    }
  }

  fleet_custom_audiences = var.enable_fleet_lb ? ["https://${var.fleet_domain}"] : []
}

module "fleet_lb" {
  source = "./modules/fleet-lb"
  count  = var.enable_fleet_lb ? 1 : 0

  project_id    = var.project_id
  region        = var.region
  environment   = var.environment
  domain        = var.fleet_domain
  services      = local.fleet_services
  redirect_host = var.fleet_redirect_host

  depends_on = [
    module.mcp_service,
    google_project_service.required,
  ]
}

# A hosted connector whose resolved decision-token mode is `enforce` refuses to boot
# without a distributed jti store. Refuse the plan instead of crash-looping the fleet:
# any service resolving to `enforce` (an explicit "enforce", an empty value, which
# leaves the in-code hosted default `enforce`, or a per-contract enforce list) needs
# enable_governance_jti_store, which wires GOVERNANCE_JTI_STORE=firestore and the
# runtime service accounts' Firestore role.
locals {
  governance_resolved_token_modes = {
    for name in keys(local.mcp_service_inputs) :
    name => lookup(var.governance_token_mode_overrides, name, var.governance_token_mode)
  }
  governance_services_needing_jti_store = [
    for name, mode in local.governance_resolved_token_modes : name
    if mode == "" || mode == "enforce" || length(var.governance_token_enforce_contracts) > 0
  ]
}

resource "terraform_data" "connector_selection_valid" {
  lifecycle {
    precondition {
      condition     = var.environment != "prod" || var.connector_selection != null
      error_message = "Production must choose its connectors: set connector_selection to the list of connectors to provision ([] for none). null means every stable server, which is the development default and would provision the whole fleet."
    }
    precondition {
      condition     = var.connector_selection == null ? true : length([for n in var.connector_selection : n if !contains(local.stable_service_names, n)]) == 0
      error_message = "connector_selection names connectors that are not stable servers in registry.json: ${var.connector_selection == null ? "" : join(", ", [for n in var.connector_selection : n if !contains(local.stable_service_names, n)])}. Stable servers: ${join(", ", local.stable_service_names)}."
    }
    precondition {
      condition     = var.connector_selection == null ? true : length(distinct(var.connector_selection)) == length(var.connector_selection)
      error_message = "connector_selection lists a connector twice."
    }
    # An override for a connector that is not selected is almost always a
    # connector someone meant to select.
    precondition {
      condition     = length(local.unselected_override_names) == 0
      error_message = "These override maps name connectors that are not selected: ${join(", ", local.unselected_override_names)}."
    }
  }
}

resource "terraform_data" "governance_enforce_requires_jti_store" {
  lifecycle {
    precondition {
      condition     = var.enable_governance_jti_store || length(local.governance_services_needing_jti_store) == 0
      error_message = "These services resolve to decision-token mode 'enforce' without a distributed jti store and would refuse to boot: ${join(", ", local.governance_services_needing_jti_store)}. Set enable_governance_jti_store = true first, or keep them at 'warn'."
    }
    # An enforcing connector with no signing secret refuses every governed write
    # (SECRET_UNCONFIGURED). Refuse the plan instead of shipping a fleet that
    # looks enforced and can write nothing, or one that cannot verify a token.
    precondition {
      condition     = var.governance_token_secret_name != "" || length(local.governance_services_needing_jti_store) == 0
      error_message = "These services resolve to decision-token mode 'enforce' but governance_token_secret_name is empty, so they cannot verify any token: ${join(", ", local.governance_services_needing_jti_store)}. Provision the shared secret and set its name first."
    }
    # The connector opens the project's default Firestore database (`new Firestore()`
    # in packages/shared/src/governance/jti-store.ts), so a named database would leave
    # the TTL policy on a database nothing writes to.
    precondition {
      condition     = !var.enable_governance_jti_store || var.governance_jti_database_name == "(default)"
      error_message = "The connectors' jti store uses the default Firestore database; set governance_jti_database_name = \"(default)\" or teach jti-store.ts the database id first."
    }
  }
}
