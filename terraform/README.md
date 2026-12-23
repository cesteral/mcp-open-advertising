# Cesteral Terraform Infrastructure

Terraform configuration for deploying the Cesteral MCP Servers to GCP Cloud Run.

## Architecture

```
terraform/
├── main.tf                         # Root orchestration (modules, locals, provider)
├── variables.tf                    # All input variables
├── outputs.tf                      # Service URLs, networking info, load balancer IP, deployment summary
├── drift-check.tf                  # Optional read-only identity for the scheduled drift check
├── moved.tf                        # State moves from the old per-server module blocks
├── backend-{dev,prod}.conf.example # GCS backend config per environment (copy to backend-<env>.conf)
├── {dev,prod}.tfvars.example       # Environment-specific values (copy to <env>.tfvars)
└── modules/
    ├── mcp-service/                # Parameterized Cloud Run service (one per stable server)
    ├── networking/                 # VPC, VPC connector, Cloud NAT, firewall rules
    ├── monitoring/                 # Uptime checks, log-based metrics, alert policies, dashboard
    └── fleet-lb/                   # Optional HTTPS load balancer for the whole fleet
```

### Module: `mcp-service`

Instantiated with `for_each` once per server whose `registry.json` `status` is `stable` (experimental servers are never deployed). Creates:

- Cloud Run v2 service with health probes
- Runtime service account with least-privilege IAM
- Secret Manager secrets (values managed externally) and the runtime's access to them
- Invoker bindings (`authorized_invokers`, or public access when `allow_unauthenticated = true`)

### Module: `networking`

Creates shared networking infrastructure:

- VPC with private Google Access
- Firewall rules (health checks, API egress)
- Only with `enable_vpc_egress = true`: a Serverless VPC Access connector and Cloud NAT, with all Cloud Run egress routed through them. Off by default: the fleet calls only public APIs, the NAT address is auto-allocated, so no platform can allowlist it, and the connector bills its minimum instances around the clock

### Module: `monitoring`

Creates observability infrastructure:

- Uptime checks per service (and for the load balancer when it is enabled), every 15 minutes by default (`monitoring_uptime_check_period`). Each check runs from every checker location and runs past the monthly free allowance are billed, so a shorter period costs money
- Log-based metrics for tool calls, tool errors, rate-limit rejections and access-denied events
- Alert policies (error rate, tool error rate, rate-limit hits, P99 latency, uptime, load balancer failure, access denied)
- Monitoring dashboard with fleet-wide widgets

### Module: `fleet-lb`

Created only when `enable_fleet_lb = true`. A global external Application Load Balancer serves every server under one domain (`fleet_domain`) by path: `https://<fleet_domain>/<platform>/mcp`. It strips the prefix before forwarding, so each service keeps serving `/mcp`, `/health` and `/.well-known/*` at its root. After the first apply, point a DNS A record for `fleet_domain` at the `fleet_lb_ip` output; the Google-managed certificate provisions once DNS resolves. Unmatched paths redirect to `fleet_redirect_host`. If the load balancer stops serving, see [load-balancer-recovery.md](../docs/runbooks/load-balancer-recovery.md).

### Drift check

`drift-check.tf` provisions, when `enable_drift_check_reader = true`, a Workload Identity Federation pool and a read-only service account. `.github/workflows/terraform-drift.yml` federates into it on a schedule and runs `scripts/check/check-terraform-drift.mjs`, which alerts when live GCP no longer matches state.

## Environments

| Environment | Project ID              | State Bucket                            | Key Differences                                                                                                                           |
| ----------- | ----------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **dev**     | `YOUR_GCP_PROJECT_DEV`  | `YOUR_GCP_PROJECT_DEV-terraform-state`  | Every stable connector, scale-to-zero, debug logging                                                                                      |
| **prod**    | `YOUR_GCP_PROJECT_PROD` | `YOUR_GCP_PROJECT_PROD-terraform-state` | Only the connectors in `connector_selection`, scale-to-zero, request-based CPU, 1 vCPU, 512Mi; warm instances only by a recorded override |

## Common Operations

### First-time setup

> The complete one-time walkthrough (bootstrap script, registry import, decision-token secret, invoker access) lives in [docs/guides/first-deploy-checklist.md](../docs/guides/first-deploy-checklist.md). The short version:

```bash
# 0. Create the state bucket and the other prerequisites (once per environment)
GCP_PROJECT_DEV=<your-project-id> ./scripts/init-gcp-project.sh dev

# 1. Copy the example files and fill in your values
cd terraform
cp backend-dev.conf.example backend-dev.conf
cp dev.tfvars.example dev.tfvars

# 2. Initialize terraform with backend config
terraform init -backend-config=backend-dev.conf

# 3. Review and apply
terraform plan -var-file=dev.tfvars -out=tfplan   # mcp_images in the tfvars, or -var-file=<images>.tfvars.json
terraform apply tfplan
```

### Choosing which connectors an environment runs

`connector_selection` (variables.tf) lists the connectors that get a Cloud Run service, monitoring and a load-balancer route. `null` (the default, and what development uses) means every stable server in `registry.json`, with exactly the resource addresses it had before the variable existed. Production must set it: the plan refuses `null` for `environment = "prod"`, and `[]` provisions no connector. An unknown name, a duplicate, or an entry for an unselected connector in `service_resource_overrides`, `governance_token_mode_overrides` or `service_auth_mode_overrides` is refused by a precondition, never silently dropped. `scripts/deploy.sh` reads the same line from `<env>.tfvars` (`node scripts/fleet.mjs selected <tfvars>`), so it builds, pins and health-checks exactly what Terraform plans. A connector that is not selected has no service: nothing can execute through it.

Cloud Run services carry `prevent_destroy`, so taking a deployed connector out of the list is **refused at plan time**, not applied. That is deliberate (see [on-demand-production.md](../docs/architecture/on-demand-production.md)); retiring a connector is a reviewed change that the owner approves.

### Retiring a connector

Taking a deployed connector out of `connector_selection` is refused at plan time on purpose (`prevent_destroy` on its Cloud Run service, runtime service account and secrets). Retire one only after the owner approves the decommission, and record that approval in the PR:

1. `terraform state rm 'module.mcp_service["<name>"]'` (a state edit, no cloud effect), reviewed and run by the person who owns the deploy.
2. Remove the name from `connector_selection`. Expect the plan to destroy that connector's monitoring only (its uptime check and its error-rate, latency and uptime alert policies, and, if the load balancer is on, its load-balancer route, uptime check and alert policy), and nothing else. Anything more is a reason to stop.
3. Delete its Cloud Run service by hand (`gcloud run services delete`). Delete a secret or the runtime service account only if the owner also wants it gone **and no other connector maps it**: `cesteral-jwt-secret-key` is mapped into every connector and must never be deleted for one connector's retirement, or every other connector fails on its next start. `state rm` also leaves the connector's IAM bindings behind; remove them by hand if wanted.
4. Re-selecting the connector later means `terraform import` of its existing service account, secrets and Cloud Run service before the first plan, because those names already exist.

Never use `-target` or `state rm` to get past the refusal without that approval. (`removed { from = module.mcp_service["x"] }` is not valid Terraform: a `removed` block cannot name a module instance key.)

**A first activation whose container fails to start.** The provider records the service as tainted, and `prevent_destroy` then refuses the replacement the next plan proposes. Fix the cause (a missing secret version, a secret-access grant that had not propagated when the revision was created), run `terraform untaint 'module.mcp_service["<name>"].google_cloud_run_v2_service.mcp_server'`, and apply: the fix is then an in-place update. An image rollback is an in-place update and is not affected.

**Drift alert after this change.** The scheduled drift check treats any lone resource creation as unexpected. This change adds one resource with no cloud effect, `terraform_data.connector_selection_valid`, so the development drift check reports it until development is next applied by its owner.

**First activation order.** Selecting a connector for the first time creates its secret containers, its runtime service account, the grants and the Cloud Run service in one apply, but the service reads each secret at version `latest`, so every secret must hold a version before the revision is created. Do it in this order: (1) create or import the connector's secrets (`scripts/create-secrets.sh`; a container that already exists must be imported, and `cesteral-jwt-secret-key` is declared by every connector module, so on a fresh project import it at every selected connector's address, `module.mcp_service["<name>"].google_secret_manager_secret.secrets["cesteral-jwt-secret-key"]` (add the connector to `connector_selection` first, then `terraform import`), or the second module's create fails because the secret exists; the same applies to every container `create-secrets.sh` already made, and to each connector activated later), (2) add a version to each, (3) plan and read it, (4) apply. If the revision still fails, recover as above.

### Local tests (no cloud access)

These are run by hand for now; they are not wired into CI (the tftest files name the 13 connectors, so update them when `pnpm promote:server` adds one).

```bash
terraform init -backend=false
terraform test                                   # tests/connector_selection.tftest.hcl, mocked google provider (Terraform >= 1.7)
scripts/check/terraform-selection-removal.sh      # dropping a deployed connector must be refused (with a negative control)
```

### Switching environments

```bash
# Re-initialize with different backend
terraform init -backend-config=backend-prod.conf -reconfigure
terraform plan -var-file=prod.tfvars ...
```

### Deploying with the deploy script

```bash
# Full build + deploy
./scripts/deploy.sh dev

# Skip Docker build (deploy images already tagged with this commit's SHA,
# or name them with --image-tag <sha>)
./scripts/deploy.sh dev --skip-build

# Preflight: changes nothing (no build or push, no import, no apply, no lock,
# gcloud's active project untouched). Needs the images to exist already.
./scripts/deploy.sh dev --plan-only
```

### Adding a new MCP server

Services are one `module "mcp_service"` with `for_each` over the stable servers in `../registry.json`, so a server that becomes stable gets its Cloud Run service, monitoring and load-balancer route. Three per-service maps are written out, and `scripts/lib/fleet-inventory.test.mjs` fails until a stable server is in each:

1. `local.service_auth_defaults` in `main.tf`: the default `MCP_AUTH_MODE`, one of the server's registry `auth.modes`.
2. The `mcp_secret_env_vars` default in `variables.tf`: env var → Secret Manager secret (`secret_names` are derived from it).
3. `mcp_images` in `dev.tfvars.example` and `prod.tfvars.example`, and in your real tfvars.

`pnpm promote:server <key>` adds the server to all three (its `mcp_secret_env_vars` entry starts with only `MCP_AUTH_SECRET_KEY`; add the platform's secrets once they exist). Cloud Build and `scripts/deploy.sh` read the server list from the registry, so they need no change. See [adding-a-new-server.md](../docs/guides/adding-a-new-server.md).

### Inspecting current state

```bash
# List all resources
terraform state list

# Show a specific resource
terraform state show 'module.mcp_service["dbm-mcp"].google_cloud_run_v2_service.mcp_server'

# View all outputs
terraform output

# Service URLs, keyed by package
terraform output service_urls
```

## Secrets Management

Secrets are created by Terraform but **values are managed externally** (via GCP Console or `gcloud`):

```bash
# Set a secret value
echo -n "my-secret-value" | gcloud secrets versions add cesteral-jwt-secret-key --data-file=-

# View secret metadata
gcloud secrets describe cesteral-jwt-secret-key

# List all secret versions
gcloud secrets versions list cesteral-jwt-secret-key
```

The secret-to-env-var mapping is the `mcp_secret_env_vars` map in `variables.tf`, keyed by package. Each service's `secret_names` list is derived from it in `local.mcp_service_inputs` to avoid dual-maintenance.

ttd-mcp maps only `MCP_AUTH_SECRET_KEY`. Callers send their own TTD token in the `TTD-Auth` header (`ttd-token` mode), so no TTD secret is mapped.

### Removing a secret from the mapping

Dropping an entry from `mcp_secret_env_vars` makes Terraform want to destroy the secret container, and `prevent_destroy` turns that into a plan error. Take the secret out of state first, which leaves it in Secret Manager untouched, then plan and apply:

```bash
terraform state rm 'module.mcp_service["<package>"].google_secret_manager_secret.secrets["<secret-name>"]'
```

The runtime accessor binding (`google_secret_manager_secret_iam_member.runtime_secret_accessor`) has no `prevent_destroy`; the plan removes it. Delete the orphaned secret by hand afterwards if nothing else uses it.

## Per-Service Resource Overrides

By default, all services share the same Cloud Run scaling/resource config. Use `service_resource_overrides` to customize specific services:

```hcl
# In prod.tfvars
service_resource_overrides = {
  "dbm-mcp" = {
    cpu_limit     = "2"
    memory_limit  = "1Gi"
    max_instances = 1
  }
}
```

## Instance cap (max 1 per service)

Every fleet service runs with `max_instances = 1` (`local.fleet_max_instances_cap` in `main.tf`, applied with `min()` so no tfvars value or override raises it). A 2025-era MCP session is held by one instance, and a client that loses its session recovers by re-initializing, which could land on another instance, so scale-out breaks sessions. There is deliberately no Cloud Run `session_affinity` and no shared store. Stateless serving for 2026-07-28 clients ([#243](https://github.com/cesteral/mcp-open-advertising/issues/243), [stateless-serving.md](../docs/architecture/stateless-serving.md)) leaves the cap unchanged. Rate limiting is per process, so the cap also keeps the per-process limits equal to the fleet limits.

## Important Notes

- **Lock file**: `.terraform.lock.hcl` is committed to version control for reproducible provider versions
- **Provider version**: Pinned to `~> 5.45` for stability
- **prevent_destroy**: Critical resources (Cloud Run services, service accounts, secrets, VPC) have `prevent_destroy` lifecycle rules
- **State moves**: `moved.tf` records the move from the 13 original per-server module blocks to `module.mcp_service["<package>"]`; a server added later needs no entry
- **State locking**: GCS backend provides automatic state locking via object generation numbers
- **Monitoring URLs**: Service URLs for uptime checks are derived dynamically from Cloud Run module outputs
