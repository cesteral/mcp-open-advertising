# Root Terraform variables for Cesteral

variable "project_id" {
  description = "GCP project ID"
  type        = string
}

variable "region" {
  description = "GCP region for resources"
  type        = string
  default     = "europe-west2"
}

variable "environment" {
  description = "Environment name (dev, prod)"
  type        = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "Environment must be dev or prod."
  }
}

variable "artifact_registry_repo_name" {
  description = "Name of Artifact Registry repository"
  type        = string
  default     = "cesteral"
}

variable "mcp_images" {
  description = "Container image per MCP service, keyed by package name (e.g. \"dbm-mcp\"). Must cover every connector in connector_selection (every stable server when it is null); Cloud Build and scripts/deploy.sh pass it as a generated var file."
  type        = map(string)
}

variable "enable_vpc_egress" {
  description = "Route Cloud Run egress through a Serverless VPC Access connector and Cloud NAT. Off by default: the fleet only calls public APIs, the NAT address is auto-allocated (so nothing can allowlist it), and the connector bills its minimum instances around the clock."
  type        = bool
  default     = false
}

variable "create_vpc" {
  description = "Create a new VPC network"
  type        = bool
  default     = true
}

variable "existing_vpc_name" {
  description = "Name of existing VPC (if create_vpc = false)"
  type        = string
  default     = ""
}

variable "existing_subnet_name" {
  description = "Name of existing subnet (if create_vpc = false)"
  type        = string
  default     = ""
}

variable "serverless_subnet_cidr" {
  description = "CIDR range for serverless subnet"
  type        = string
  default     = "10.8.0.0/28"
}

variable "connector_machine_type" {
  description = "Machine type for VPC connector"
  type        = string
  default     = "e2-micro"
}

variable "connector_min_instances" {
  description = "Min VPC connector instances"
  type        = number
  default     = 2
}

variable "connector_max_instances" {
  description = "Max VPC connector instances"
  type        = number
  default     = 3
}

variable "connector_min_throughput" {
  description = "Min throughput in Mbps"
  type        = number
  default     = 200
}

variable "connector_max_throughput" {
  description = "Max throughput in Mbps"
  type        = number
  default     = 300
}

variable "enable_nat_logging" {
  description = "Enable Cloud NAT logging"
  type        = bool
  default     = true
}

variable "nat_log_filter" {
  description = "NAT log filter"
  type        = string
  default     = "ERRORS_ONLY"
}

variable "nat_min_ports_per_vm" {
  description = "Min ports per VM for NAT"
  type        = number
  default     = 64
}

variable "enable_endpoint_independent_mapping" {
  description = "Enable endpoint independent mapping for NAT"
  type        = bool
  default     = false
}

variable "min_instances" {
  description = "Minimum Cloud Run instances"
  type        = number
  default     = 0
}

variable "max_instances" {
  description = "Maximum Cloud Run instances. Capped at 1 per MCP service in main.tf (local.fleet_max_instances_cap) until stateless MCP (#243) ships."
  type        = number
  default     = 1
}

variable "cpu_limit" {
  description = "CPU limit"
  type        = string
  default     = "1"
}

variable "memory_limit" {
  description = "Memory limit"
  type        = string
  default     = "512Mi"
}

variable "cpu_always_allocated" {
  description = "Keep CPU always allocated"
  type        = bool
  default     = false
}

variable "allow_unauthenticated" {
  description = "Allow unauthenticated access"
  type        = bool
  default     = false
}

variable "authorized_invokers" {
  description = "List of authorized invokers"
  type        = list(string)
  default     = []
}

variable "service_resource_overrides" {
  description = "Per-service Cloud Run resource overrides keyed by service name. Every field is optional; an unset field takes the fleet value (min_instances, cpu_limit, memory_limit, cpu_always_allocated). max_instances can only lower the fleet cap of 1 (local.fleet_max_instances_cap). A warm connector (min_instances >= 1) is a recorded decision: say what measured usage justifies it in the tfvars comment."
  type = map(object({
    min_instances        = optional(number)
    max_instances        = optional(number)
    cpu_limit            = optional(string)
    memory_limit         = optional(string)
    cpu_always_allocated = optional(bool)
  }))
  default = {}
}

variable "startup_cpu_boost" {
  description = "Cloud Run startup CPU boost: extra CPU while an instance starts (speeds the process start, not the startup probe wait). Off by default so an existing deployment plans no change; the production example turns it on."
  type        = bool
  default     = false
}

variable "connector_selection" {
  description = "The connectors (package names, e.g. \"meta-mcp\") that get a Cloud Run service, monitoring and a load-balancer route. null (the default) means every stable server in registry.json, which is what the development fleet runs and keeps its Terraform addresses unchanged. A list provisions exactly those, and [] provisions none. Production must set it explicitly (the plan refuses prod with null): a connector that is not listed has no service, so nothing can execute through it. Names must be stable servers. Removing a name that is deployed is refused by prevent_destroy; see terraform/README.md, 'Retiring a connector'."
  type        = list(string)
  default     = null
}

variable "service_auth_mode_overrides" {
  description = "Per-service MCP auth mode overrides keyed by service name"
  type        = map(string)
  default     = {}
}

variable "log_level" {
  description = "Logging level"
  type        = string
  default     = "info"
}

variable "governance_token_mode" {
  description = "Fleet-wide decision-token enforcement mode (GOVERNANCE_TOKEN_MODE) for the Cesteral-operated deployment: off | warn | enforce. Defaults to 'enforce', matching the in-code hosted default (HOSTED_DEFAULT_TOKEN_MODE), and is pinned explicitly so a change to that default never moves the fleet silently. Enforce needs enable_governance_jti_store and governance_token_secret_name (the plan refuses it without them); 'warn' was a time-limited owner exception (19 Dec 2026) that the 23 Dec 2026 ruling supersedes for operational hosted deployments. Weaken one connector with governance_token_mode_overrides instead of the whole fleet. Off-hosted the code default stays 'off'."
  type        = string
  default     = "enforce"
  validation {
    condition     = contains(["", "off", "warn", "enforce"], var.governance_token_mode)
    error_message = "governance_token_mode must be one of: off, warn, enforce (or empty to leave unset)."
  }
}

variable "governance_token_mode_overrides" {
  description = "Per-connector decision-token mode, keyed by package name (e.g. { \"meta-mcp\" = \"warn\" }). Wins over governance_token_mode for that service only, so the fleet can run 'enforce' while one connector is held at 'warn' until its sandbox is proven."
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for m in values(var.governance_token_mode_overrides) : contains(["off", "warn", "enforce"], m)])
    error_message = "governance_token_mode_overrides values must be one of: off, warn, enforce."
  }
}

variable "governance_token_secret_name" {
  description = "Name of the EXISTING Secret Manager secret holding the shared decision-token signing secret (GOVERNANCE_DECISION_TOKEN_SECRET). Shared by every service in the fleet and by the governance layer's mint side, so it is provisioned out-of-band (gcloud / console), never created by terraform. Threaded to every mcp-service module: each wires the env var and grants its runtime SA secretAccessor. Empty disables the wiring (warn-mode verdicts then read SECRET_UNCONFIGURED). See docs/governance/decision-token-rollout-and-rotation.md."
  type        = string
  default     = ""
}

variable "governance_token_secret_previous_name" {
  description = "Name of the EXISTING Secret Manager secret holding the previous decision-token signing secret (GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS). Set ONLY while a zero-downtime rotation is in flight — the referenced secret must have at least one version or Cloud Run revision deploys fail. Empty (the steady state) leaves the env unset."
  type        = string
  default     = ""
}

variable "request_state_secret_name" {
  description = "Name of the EXISTING Secret Manager secret holding the shared MRTR requestState sealing key (MCP_REQUEST_STATE_SECRET, at least 32 characters). Every instance of every service must hold the same key, or a destructive-op confirmation retry that lands on another instance fails closed with -32602, so it is provisioned out-of-band (gcloud / console), never created by terraform. Threaded to every mcp-service module: each wires the env var and grants its runtime SA secretAccessor. Empty leaves the env unset (the server then derives the key from MCP_AUTH_SECRET_KEY in jwt mode, else a random per-process key). See docs/architecture/confirmation-mrtr.md."
  type        = string
  default     = ""
}

variable "governance_token_enforce_contracts" {
  description = "contractIds staged into enforce mode via GOVERNANCE_TOKEN_MODE_ENFORCE_CONTRACTS (highest precedence in resolveTokenMode), letting proven contracts enforce while the fleet mode stays 'warn'. Add contracts only after their decision_token_verification audit lines show steady ok:true with definitionHashVerified:true — see the rollout runbook."
  type        = list(string)
  default     = []
}

variable "enable_required_apis" {
  description = "Manage the GCP service APIs the stack needs (run, secretmanager, vpcaccess, ...) as terraform resources with disable_on_destroy=false. Requires the deploying principal to hold roles/serviceusage.serviceUsageAdmin (granted to terraform-deployer by scripts/init-gcp-project.sh). Set false when APIs are managed out-of-band."
  type        = bool
  default     = true
}

variable "mcp_secret_env_vars" {
  description = "Env var to Secret Manager secret mapping per MCP service, keyed by package name. Setting it replaces the whole map, so list every stable service in registry.json."
  type = map(map(object({
    secret_name = string
    version     = string
  })))
  default = {
    "dbm-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      SERVICE_ACCOUNT_JSON = {
        secret_name = "cesteral-dbm-service-account-json"
        version     = "latest"
      }

    }
    "dv360-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      DV360_SERVICE_ACCOUNT_JSON = {
        secret_name = "cesteral-dv360-service-account-json"
        version     = "latest"
      }

    }
    "ttd-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }

    }
    "gads-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      GADS_CLIENT_ID = {
        secret_name = "cesteral-gads-client-id"
        version     = "latest"
      }
      GADS_CLIENT_SECRET = {
        secret_name = "cesteral-gads-client-secret"
        version     = "latest"
      }
      GADS_REFRESH_TOKEN = {
        secret_name = "cesteral-gads-refresh-token"
        version     = "latest"
      }
      GADS_LOGIN_CUSTOMER_ID = {
        secret_name = "cesteral-gads-login-customer-id"
        version     = "latest"
      }

    }
    "meta-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      META_ACCESS_TOKEN = {
        secret_name = "cesteral-meta-access-token"
        version     = "latest"
      }
      META_APP_ID = {
        secret_name = "cesteral-meta-app-id"
        version     = "latest"
      }
      META_APP_SECRET = {
        secret_name = "cesteral-meta-app-secret"
        version     = "latest"
      }

    }
    "linkedin-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      LINKEDIN_ACCESS_TOKEN = {
        secret_name = "cesteral-linkedin-access-token"
        version     = "latest"
      }
      LINKEDIN_CLIENT_ID = {
        secret_name = "cesteral-linkedin-client-id"
        version     = "latest"
      }
      LINKEDIN_CLIENT_SECRET = {
        secret_name = "cesteral-linkedin-client-secret"
        version     = "latest"
      }
      LINKEDIN_REFRESH_TOKEN = {
        secret_name = "cesteral-linkedin-refresh-token"
        version     = "latest"
      }

    }
    "tiktok-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      TIKTOK_ACCESS_TOKEN = {
        secret_name = "cesteral-tiktok-access-token"
        version     = "latest"
      }
      TIKTOK_ADVERTISER_ID = {
        secret_name = "cesteral-tiktok-advertiser-id"
        version     = "latest"
      }
      TIKTOK_APP_ID = {
        secret_name = "cesteral-tiktok-app-id"
        version     = "latest"
      }
      TIKTOK_APP_SECRET = {
        secret_name = "cesteral-tiktok-app-secret"
        version     = "latest"
      }
      TIKTOK_REFRESH_TOKEN = {
        secret_name = "cesteral-tiktok-refresh-token"
        version     = "latest"
      }

    }
    "cm360-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      CM360_SERVICE_ACCOUNT_JSON = {
        secret_name = "cesteral-cm360-service-account-json"
        version     = "latest"
      }

    }
    "snapchat-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      SNAPCHAT_ACCESS_TOKEN = {
        secret_name = "cesteral-snapchat-access-token"
        version     = "latest"
      }
      SNAPCHAT_AD_ACCOUNT_ID = {
        secret_name = "cesteral-snapchat-ad-account-id"
        version     = "latest"
      }
      SNAPCHAT_ORG_ID = {
        secret_name = "cesteral-snapchat-org-id"
        version     = "latest"
      }
      SNAPCHAT_APP_ID = {
        secret_name = "cesteral-snapchat-app-id"
        version     = "latest"
      }
      SNAPCHAT_APP_SECRET = {
        secret_name = "cesteral-snapchat-app-secret"
        version     = "latest"
      }
      SNAPCHAT_REFRESH_TOKEN = {
        secret_name = "cesteral-snapchat-refresh-token"
        version     = "latest"
      }

    }
    "sa360-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      SA360_CLIENT_ID = {
        secret_name = "cesteral-sa360-client-id"
        version     = "latest"
      }
      SA360_CLIENT_SECRET = {
        secret_name = "cesteral-sa360-client-secret"
        version     = "latest"
      }
      SA360_REFRESH_TOKEN = {
        secret_name = "cesteral-sa360-refresh-token"
        version     = "latest"
      }
      SA360_LOGIN_CUSTOMER_ID = {
        secret_name = "cesteral-sa360-login-customer-id"
        version     = "latest"
      }

    }
    "pinterest-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      PINTEREST_ACCESS_TOKEN = {
        secret_name = "cesteral-pinterest-access-token"
        version     = "latest"
      }
      PINTEREST_AD_ACCOUNT_ID = {
        secret_name = "cesteral-pinterest-ad-account-id"
        version     = "latest"
      }
      PINTEREST_APP_ID = {
        secret_name = "cesteral-pinterest-app-id"
        version     = "latest"
      }
      PINTEREST_APP_SECRET = {
        secret_name = "cesteral-pinterest-app-secret"
        version     = "latest"
      }
      PINTEREST_REFRESH_TOKEN = {
        secret_name = "cesteral-pinterest-refresh-token"
        version     = "latest"
      }

    }
    "amazon-dsp-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      AMAZON_DSP_ACCESS_TOKEN = {
        secret_name = "cesteral-amazon-dsp-access-token"
        version     = "latest"
      }
      AMAZON_DSP_PROFILE_ID = {
        secret_name = "cesteral-amazon-dsp-profile-id"
        version     = "latest"
      }
      AMAZON_DSP_CLIENT_ID = {
        secret_name = "cesteral-amazon-dsp-client-id"
        version     = "latest"
      }
      AMAZON_DSP_APP_ID = {
        secret_name = "cesteral-amazon-dsp-app-id"
        version     = "latest"
      }
      AMAZON_DSP_APP_SECRET = {
        secret_name = "cesteral-amazon-dsp-app-secret"
        version     = "latest"
      }
      AMAZON_DSP_REFRESH_TOKEN = {
        secret_name = "cesteral-amazon-dsp-refresh-token"
        version     = "latest"
      }

    }
    "msads-mcp" = {
      MCP_AUTH_SECRET_KEY = {
        secret_name = "cesteral-jwt-secret-key"
        version     = "latest"
      }
      MSADS_ACCESS_TOKEN = {
        secret_name = "cesteral-msads-access-token"
        version     = "latest"
      }
      MSADS_DEVELOPER_TOKEN = {
        secret_name = "cesteral-msads-developer-token"
        version     = "latest"
      }
      MSADS_CUSTOMER_ID = {
        secret_name = "cesteral-msads-customer-id"
        version     = "latest"
      }
      MSADS_ACCOUNT_ID = {
        secret_name = "cesteral-msads-account-id"
        version     = "latest"
      }

    }
  }
}

variable "enable_gcs_persistence" {
  description = "Enable shared GCS-backed persistence for learning system data"
  type        = bool
  default     = false
}

variable "gcs_bucket_name" {
  description = "Shared GCS bucket name for learnings/findings/interaction logs"
  type        = string
  default     = ""
  validation {
    condition     = !var.enable_gcs_persistence || length(trimspace(var.gcs_bucket_name)) > 0
    error_message = "gcs_bucket_name must be set when enable_gcs_persistence is true."
  }
}

variable "enable_report_spill" {
  description = "Enable GCS-backed CSV spill for large reports (REPORT_SPILL_BUCKET)"
  type        = bool
  default     = false
}

variable "report_spill_bucket_name" {
  description = "GCS bucket name for the report CSV spill feature. Objects are short-lived (24h lifecycle)."
  type        = string
  default     = ""
  validation {
    condition     = !var.enable_report_spill || length(trimspace(var.report_spill_bucket_name)) > 0
    error_message = "report_spill_bucket_name must be set when enable_report_spill is true."
  }
}

variable "enable_governance_jti_store" {
  description = <<-EOT
    Provision the Firestore database + TTL policy backing decision-token replay
    protection (issue #167). Required before any server can run
    GOVERNANCE_TOKEN_MODE=enforce on multi-instance Cloud Run: without a
    distributed jti store, a replayed decision token routed to a second instance
    is accepted as fresh and the governed write executes twice. On by default
    because the fleet default is 'enforce'; turn it off only together with a
    'warn' or 'off' governance_token_mode.
  EOT
  type        = bool
  default     = true
}

variable "governance_jti_database_name" {
  description = <<-EOT
    Firestore database ID for the governance jti store. "(default)" uses the
    project's default database — set an explicit name to keep replay-protection
    bookkeeping isolated from any other Firestore use in the project.
  EOT
  type        = string
  default     = "(default)"
}

variable "governance_jti_location" {
  description = "Firestore location for the governance database (e.g. eur3, nam5, europe-west2). Immutable after creation."
  type        = string
  default     = "eur3"
}

variable "governance_jti_collection" {
  description = <<-EOT
    Firestore collection holding consumed jti documents. Must match
    GOVERNANCE_JTI_COLLECTION on the service revisions (the code default is
    "governance_jti"); a mismatch means the TTL policy targets a collection
    nothing writes to, and the real one grows unbounded.
  EOT
  type        = string
  default     = "governance_jti"
}

variable "enable_tiktok_app_quota_store" {
  description = <<-EOT
    Count TikTok's app-wide quota (#503) in Firestore instead of in each
    process: sets TIKTOK_APP_QUOTA_STORE=firestore on tiktok-mcp, grants its
    runtime service account Firestore access, and puts a TTL policy on the
    bucket documents. Off by default, matching the code default `memory`, which
    is exact while one process serves the app. A Firestore error refuses the
    TikTok request, so this adds a dependency to every TikTok call.
  EOT
  type        = bool
  default     = false
}

variable "tiktok_app_quota_database_name" {
  description = <<-EOT
    Firestore database ID for the TikTok quota store. "(default)" shares the
    project's default database with the governance jti store (one database
    resource serves both); any other name creates its own database and is
    passed to the service as TIKTOK_APP_QUOTA_FIRESTORE_DATABASE.
  EOT
  type        = string
  default     = "(default)"
}

variable "tiktok_app_quota_location" {
  description = "Firestore location for a separate TikTok quota database. Empty uses governance_jti_location. Ignored when the store shares the governance database. Immutable after creation."
  type        = string
  default     = ""
}

variable "tiktok_app_quota_collection" {
  description = <<-EOT
    Firestore collection holding the TikTok quota buckets. Passed to the service
    as TIKTOK_APP_QUOTA_FIRESTORE_COLLECTION and used for the TTL policy, so the
    two always agree (the code default is "tiktok_app_quota").
  EOT
  type        = string
  default     = "tiktok_app_quota"
  validation {
    condition     = length(trimspace(var.tiktok_app_quota_collection)) > 0 && !strcontains(var.tiktok_app_quota_collection, "/")
    error_message = "tiktok_app_quota_collection must be a non-empty top-level collection id (no \"/\")."
  }
}

variable "monitoring_notification_channels" {
  description = "Notification channel IDs for monitoring alerts"
  type        = list(string)
  default     = []
}

variable "monitoring_error_rate_threshold" {
  description = "5xx error percentage threshold for alerting (0-100)"
  type        = number
  default     = 5
  validation {
    condition     = var.monitoring_error_rate_threshold >= 0 && var.monitoring_error_rate_threshold <= 100
    error_message = "monitoring_error_rate_threshold must be between 0 and 100."
  }
}

variable "monitoring_latency_p99_threshold_ms" {
  description = "P99 latency threshold in milliseconds for alerting"
  type        = number
  default     = 5000
}

variable "monitoring_uptime_check_period" {
  description = "Uptime check frequency. Each check runs from every checker location, and runs past the per-project monthly free allowance are billed, so with two checks per server 900s keeps the fleet inside it where 300s does not."
  type        = string
  default     = "900s"
}

variable "monitoring_notification_email" {
  description = "Email address for monitoring alert notifications"
  type        = string
  default     = ""
}

variable "enable_fleet_lb" {
  description = "Provision the global HTTPS load balancer serving every MCP server under fleet_domain with path-based routing. Adds the LB origin to each service's accepted ID-token audiences."
  type        = bool
  default     = false
}

variable "fleet_domain" {
  description = "Domain the fleet load balancer serves (e.g. mcp.cesteral.com). Required when enable_fleet_lb is true; DNS for it must point at the LB IP output before the managed certificate can provision."
  type        = string
  default     = ""

  validation {
    condition     = var.fleet_domain == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.fleet_domain))
    error_message = "fleet_domain must be a bare FQDN (no scheme, no path, no trailing dot)."
  }
}

variable "fleet_redirect_host" {
  description = "Host the fleet load balancer redirects unmatched paths to (the public website)."
  type        = string
  default     = "cesteral.com"
}
