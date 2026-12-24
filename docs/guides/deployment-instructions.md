# Deployment Instructions

This guide covers the full deployment flow for Cesteral MCP Servers on GCP Cloud Run, both behind the Cesteral Intelligence governance layer and **standalone self-hosted**. Only servers with registry `status: "stable"` are deployed (`node scripts/fleet.mjs deployable`).

> **Deploying to a fresh GCP project?** Walk [first-deploy-checklist.md](./first-deploy-checklist.md) once — it covers the one-time bootstrap (state bucket, registry import, invoker access, decision-token secret) that routine redeploys assume.

## Prerequisites

- **gcloud CLI** — authenticated with access to the target GCP project
- **Terraform** >= 1.5.0
- **Docker** — for building container images
- **Node.js** >= 26 and **pnpm** 10 (the root `package.json` pins `packageManager`; Node 26 ships no corepack, so use `npx -y pnpm@<version>` or a global install)
- **GCP project** with billing enabled (one per environment: dev, prod)

## Deployment Modes

Cesteral MCP Servers are stateless connectors. They never persist platform credentials — they receive them per-request and use them for that request only. How credentials reach the servers depends on the deployment mode.

### Behind a Governance Layer (Hosted)

MCP servers run behind a control plane such as Cesteral Intelligence, which stores the platform credentials, onboards users and relays credentials on each request.

**What you need in Secret Manager:** `cesteral-jwt-secret-key` (MCP ingress authentication between the control plane and the servers), plus the shared decision-token and `requestState` secrets described in the [first-deploy checklist](./first-deploy-checklist.md), plus every secret the default map mounts for each connector you select (a mounted secret with no version fails that connector's first revision).

**How credentials flow:**

1. The user stores platform credentials in the control plane, encrypted at rest
2. On each request, the control plane injects them as HTTP headers
3. The MCP server's auth strategy extracts credentials from headers, uses them for the API call, discards them

### Standalone / Self-Hosted Mode

You run the MCP servers directly without Intelligence. Platform credentials are stored in GCP Secret Manager and mounted as environment variables on each Cloud Run service.

**What you need in Secret Manager:** The full credential set for every platform you want to use (see Step 3).

## Step 1: Authenticate

```bash
# Login to gcloud
gcloud auth login

# Set application default credentials (needed for Terraform)
gcloud auth application-default login
```

## Step 2: Initialize GCP Project

Run the one-time project setup script. This is idempotent — safe to re-run.

```bash
./scripts/init-gcp-project.sh <dev|prod>
```

**What it creates:**

| Resource                      | Details                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| **GCP APIs**                  | 13 APIs enabled (Cloud Run, Secret Manager, Artifact Registry, VPC Access, Cloud Build, etc.) |
| **Artifact Registry**         | `cesteral` Docker repository in `europe-west2`                                                |
| **Terraform state bucket**    | `{PROJECT_ID}-terraform-state` with versioning; noncurrent versions deleted after 90 days     |
| **Build artifacts bucket**    | `{PROJECT_ID}-build-artifacts`                                                                |
| **Terraform service account** | `terraform-deployer@{PROJECT_ID}.iam.gserviceaccount.com` with least-privilege roles          |

## Step 3: Populate Secrets

```bash
./scripts/create-secrets.sh <dev|prod>
```

This script interactively prompts for each secret. It checks if each secret already exists and offers to update or skip.

The script prompts for every secret. A blank answer leaves the secret without a version.

**Behind a governance layer:** Give a value to `cesteral-jwt-secret-key` and to every other secret a selected connector maps (see `terraform/README.md`, "First activation order"). Each must hold a version before the connector's first revision, or that revision fails. Leave blank only the platform secrets of connectors you have not selected.

**Self-hosted mode:** Populate all secrets for the platforms you need. The [secret collection sheet](./secret-collection-sheet.md) lists every secret the script creates (45 in all) and where each value comes from.

> **Upgrading an existing environment (TTD):** `cesteral-ttd-partner-id` and `cesteral-ttd-api-secret` are no longer created or mapped, because ttd-mcp never read them. In an environment that already has them in Terraform state, run `terraform state rm` on the two `google_secret_manager_secret.secrets[...]` entries of `module.mcp_service["ttd-mcp"]` before the next plan (see [terraform/README.md](../../terraform/README.md#removing-a-secret-from-the-mapping)); the secrets are `prevent_destroy`, so the plan fails otherwise. The secrets stay in Secret Manager until you delete them.

The decision-token and `requestState` secrets are not created by this script; see the [first-deploy checklist](./first-deploy-checklist.md).

## Step 4: Build & Deploy

```bash
./scripts/deploy.sh <dev|prod> [--plan-only | --build-only] [--skip-build] [--image-tag <sha>] [--source-ref <ref>] [--rollback-from <record>]
```

**Flags:**

| Flag              | Effect                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--skip-build`    | Skip Docker build/push; deploy existing images tagged with the current commit SHA (or `--image-tag <sha>`). Stops if any service lacks that tag; never uses `latest`    |
| `--image-tag`     | With `--skip-build`: the tag to pin every service to                                                                                                                    |
| `--plan-only`     | Preflight: checks the images exist, plans, and changes nothing (no build or push, no import, no apply, no state lock, no gcloud project switch). Writes a deploy record |
| `--source-ref`    | Build from that git ref in a temporary worktree, so the tooling can be newer than the code shipped                                                                      |
| `--build-only`    | Build, push and record digests, then stop before Terraform                                                                                                              |
| `--rollback-from` | Redeploy the previous images (by digest) named in the record of a deploy                                                                                                |

**What it does:**

1. Builds the Docker image of each selected server (`connector_selection`; every deployable server in dev when unset) in turn for `linux/amd64` (tagged with the git SHA)
2. Pushes images to Artifact Registry (`europe-west2-docker.pkg.dev`)
3. Initializes Terraform with the environment backend config (importing the Artifact Registry repo on a fresh state)
4. Runs `terraform plan`, pinning every service to the SHA-tagged image
5. **Production only:** Displays the plan and requires manual `yes/no` confirmation
6. Applies Terraform (creates/updates Cloud Run services, networking, monitoring)
7. Runs post-deploy health checks (`/health` endpoint, up to 24 retries × 5s per service)
8. **On health check failure:** Auto-rollback to the previous Cloud Run revision

### Environment Differences

| Setting           | Dev               | Prod                                                       |
| ----------------- | ----------------- | ---------------------------------------------------------- |
| Min instances     | 0 (scale to zero) | 0 (scale to zero; warm only by a recorded override)        |
| Max instances     | 1                 | 1 (capped until stateless MCP, #243)                       |
| CPU / Memory      | 1 vCPU / 512Mi    | 1 vCPU / 512Mi, request-based CPU (override per connector) |
| Log level         | `debug`           | `info`                                                     |
| Cloud NAT logging | ALL               | ERRORS only                                                |

## Step 5: Verify

```bash
./scripts/smoke-test.sh <dev|prod>
```

**What it checks for each deployable server:**

1. Resolves the Cloud Run service URL via `gcloud`
2. `GET /health` — expects HTTP 200
3. `POST /mcp` with a JSON-RPC `ping` — expects a `"result"` in the response

Outputs `[PASS]`, `[FAIL]`, or `[INFO]` (skipped — not deployed) per server. Exits with code 1 if any server fails.

## Promotion Gate (before deploying to prod)

- `pnpm run build`, `pnpm run typecheck` and `pnpm run test` pass (or CI is green on the commit)
- `terraform validate` and `tflint --recursive` pass
- The `terraform plan` for the environment has been reviewed
- Every required Secret Manager secret exists and holds a version
- The dev deployment passes `./scripts/smoke-test.sh dev`, and Cloud Logging shows no startup or secret-resolution errors
- Each service has a previous healthy revision to roll back to

## CI/CD Alternative

Instead of the manual `deploy.sh` flow, use Cloud Build for automated deployments.

### Cloud Build Pipeline (`cloudbuild.yaml`)

No trigger is configured in this repo; submit it by hand. It is **build-only by default**:

1. **Test**: `pnpm install`, registry checks, `build`, `typecheck`, `test` (two packages at a time)
2. **Build images**: one at a time, so images after the first reuse the cached monorepo build
3. **Vulnerability scan**: Trivy, blocking on fixable HIGH/CRITICAL findings
4. **Push images** to Artifact Registry
5. **Terraform validate and tflint**, against `terraform init -backend=false`

```bash
gcloud builds submit --config=cloudbuild.yaml --region=europe-west2 \
  --substitutions=_ENVIRONMENT=dev,SHORT_SHA=$(git rev-parse --short=8 HEAD)
```

`SHORT_SHA` is only filled in by triggers, so pass it on a manual submit.

With `_DEPLOY=true` it also runs Terraform plan and apply (by image digest), then health checks with auto-rollback. For `prod` the apply step is skipped unless `_CONFIRM_PROD_APPLY=true`; the reviewed plan is saved to the build-artifacts bucket. That needs a build service account allowed to plan and apply the whole stack, including project IAM bindings, which is effectively Owner. The default compute service account only has `roles/cloudbuild.builds.builder`, so until such an identity is chosen, deploy with `scripts/deploy.sh`. A deploying run also needs the gitignored `terraform/<env>.tfvars` and `terraform/backend-<env>.conf` in the upload.

Machine: the default pool (`e2-standard-2`). The timeout is 90 minutes.

> **Production note:** Add a [Cloud Build approval gate](https://cloud.google.com/build/docs/securing-builds/gate-builds-on-approval) before the `terraform-apply` step for production environments.

### Manual Build Only (`cloudbuild-manual.yaml`)

Builds and pushes images without running Terraform. Useful for iterating on Docker images.

```bash
gcloud builds submit --config=cloudbuild-manual.yaml \
  --substitutions=_ENVIRONMENT=dev
```

Timeout: 60 minutes (the 13 images build one at a time).

## Credential Architecture

Cesteral uses a 3-tier credential model that keeps MCP servers stateless:

```
┌─────────────────────────────────────────────┐
│  Tier 1: Storage                            │
│  Control plane (hosted) or                  │
│  GCP Secret Manager (self-hosted)           │
└──────────────────┬──────────────────────────┘
                   │ decrypted per-request
┌──────────────────▼──────────────────────────┐
│  Tier 2: Relay                              │
│  HTTP headers (hosted) or                   │
│  env vars (self-hosted mode)                │
└──────────────────┬──────────────────────────┘
                   │ extracted by auth strategy
┌──────────────────▼──────────────────────────┐
│  Tier 3: Usage                              │
│  MCP server auth adapter creates API client │
│  Credentials used for request, then dropped │
└─────────────────────────────────────────────┘
```

Each server has a platform-specific auth strategy (e.g., `MetaBearerAuthStrategy`, `TtdTokenAuthStrategy`) that extracts credentials from the request and creates a per-session API client. Servers never write credentials to disk or database.

## Troubleshooting

### Permission Denied on `gcloud` or `terraform`

- Ensure you've run `gcloud auth login` and `gcloud auth application-default login`
- Verify your account has the required IAM roles on the target project
- For Terraform, check that the `terraform-deployer` service account exists (run `init-gcp-project.sh`)

### Terraform State Locked

Another Terraform process is holding the state lock.

```bash
# Check who holds the lock
terraform force-unlock <LOCK_ID>
```

Only force-unlock if you're certain no other process is running. The lock ID is shown in the error message.

### Health Check Failures After Deploy

The deploy script auto-rolls back on health check failure. To investigate:

```bash
# Check Cloud Run logs
gcloud run services logs tail <server-name> --region=europe-west2

# Check the service status
gcloud run services describe <server-name> --region=europe-west2

# Manually test the endpoint
curl -s https://<service-url>/health
curl -s -X POST https://<service-url>/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"ping","id":1}'
```

Common causes: missing secrets, incorrect secret versions, startup crashes (check logs).

### Secret Not Found

```bash
# List all secrets in the project
gcloud secrets list --project=<PROJECT_ID>

# Check if a specific secret has versions
gcloud secrets versions list <SECRET_NAME> --project=<PROJECT_ID>

# Re-run the secret creation script
./scripts/create-secrets.sh <dev|prod>
```

### Docker Build Failures

```bash
# Build a single server locally to debug
docker build --build-arg SERVER_NAME=dv360-mcp -t test-build .

# Or build via pnpm first to catch TypeScript errors
cd packages/<server-name> && pnpm run build
```

### Terraform Plan Shows Unexpected Changes

```bash
# Inspect current state
cd terraform && terraform show

# Refresh state from GCP (read-only)
terraform plan -refresh-only -var-file=<env>.tfvars
```
