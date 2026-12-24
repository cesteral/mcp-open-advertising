# Cesteral Scripts

Helper scripts for building, checking, releasing and deploying the Cesteral MCP servers. The deployment scripts are described in detail further down; this page starts with an index of everything.

## Script index

Most scripts have a `pnpm run` alias in the root `package.json`; use the alias where one is listed. A script path named in `package.json`, a workflow, Cloud Build or the Dockerfile is checked by `scripts/lib/script-path-references.test.mjs`, so a moved script fails CI instead of failing on a tag or a timer.

### Run, build and test locally

| Script                | Run it as                                       | What it does                                                                                                                                                                                                                                                                        |
| --------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev-server.sh`       | `./scripts/dev-server.sh <server>`              | Runs one server locally on its registry port.                                                                                                                                                                                                                                       |
| `build-all.sh`        | `./scripts/build-all.sh`                        | Cleans, then builds every package with Turborepo.                                                                                                                                                                                                                                   |
| `ci-local.mjs`        | `pnpm ci:local`                                 | Runs the PR CI workflow's steps locally. The steps are read from `.github/workflows/ci.yml` at run time.                                                                                                                                                                            |
| `conformance-test.sh` | `pnpm test:conformance` / `test:conformance:ci` | Runs the MCP conformance suite against one or all servers (`--full` runs the slow active suite).                                                                                                                                                                                    |
| `fleet.mjs`           | `node scripts/fleet.mjs servers`                | Prints the fleet's server list (`deployable`: stable servers only; `selected <tfvars> [--require]`: the connectors an environment runs, its `connector_selection` or every stable server; `port <pkg>`: one server's port) from `registry.json`, for shell scripts and Cloud Build. |

### Add a server

| Script               | Run it as                   | What it does                                                                                                                                                                 |
| -------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new-server.mjs`     | `pnpm new:server <key> ...` | Scaffolds an experimental, read-only server from `templates/server/` (`--type`, `--with-writes`; `--add-write-stubs` adds governed write stubs later). Logic in `scaffold/`. |
| `promote-server.mjs` | `pnpm promote:server <key>` | Makes an experimental server stable (published and deployed) once it meets its type's contract.                                                                              |

See [adding-a-new-server.md](../docs/guides/adding-a-new-server.md).

### Deploy and operate (GCP)

| Script                | Run it as                               | What it does                                                                                      |
| --------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `init-gcp-project.sh` | `./scripts/init-gcp-project.sh <env>`   | One-time bootstrap of a GCP project. [Details](#1-init-gcp-projectsh).                            |
| `create-secrets.sh`   | `./scripts/create-secrets.sh <env>`     | Creates the Secret Manager entries. [Details](#2-create-secretssh).                               |
| `deploy.sh`           | `./scripts/deploy.sh <env> [--plan-only | --build-only] [--skip-build] [--image-tag <sha>] [--source-ref <ref>] [--rollback-from <record>]` | Builds and pushes the images, pins them by digest, then applies Terraform. [Details](#3-deploysh). |
| `smoke-test.sh`       | `./scripts/smoke-test.sh <dev\|prod>`   | For each stable server, checks `/health` and an MCP `ping` on `/mcp`.                             |

Each takes `dev` or `prod` and reads the project ID from `GCP_PROJECT_DEV` or `GCP_PROJECT_PROD`.

### Release

| Script                      | Run it as                                        | What it does                                                                                                                                        |
| --------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish-all.sh`            | `./scripts/publish-all.sh [--dry-run]`           | Publishes the packages to npm and the MCP Registry. The tag-triggered `release.yml` calls it. See [publishing](../docs/guides/publishing.md).       |
| `inspect-tarball.mjs`       | `node scripts/inspect-tarball.mjs <tgz>`         | Pre-publish check of a packed tarball (called by `publish-all.sh`).                                                                                 |
| `is-governed-package.mjs`   | `node scripts/is-governed-package.mjs <pkg>`     | Exit 0 if the package is `governed: true` in `registry.json` (called by `publish-all.sh`).                                                          |
| `wait-for-npm-versions.mjs` | `node scripts/wait-for-npm-versions.mjs --fleet` | Waits, bounded, until npm serves every package's workspace version, before the MCP Registry step (#507; run by `release.yml` and `publish-all.sh`). |

### `check/`: guards that fail CI

Read-only; each exits non-zero on a violation.

| Script                                       | Alias                                                    | Guards against                                                                                                                              |
| -------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `check-account-scope.mjs`                    | `check:account-scope`                                    | A single-account tool that reads the session's account id but never calls `assertAccountScope()`.                                           |
| `check-contract-version-bump.mjs`            | `check:contract-version-bump`                            | Editing a contract library's `src/` without a version bump (PR guard).                                                                      |
| `check-contract-hash-published-parity.mjs`   | `check:contract-hash-parity`                             | The workspace `contract-hash` hashing differently from the published package (release guard).                                               |
| `check-contract-schema-published-parity.mjs` | `check:contract-schema-parity`                           | The workspace `contract-schema` accepting different annotations than the published package (release guard).                                 |
| `check-doc-tool-counts.mjs`                  | `check:doc-tool-counts`                                  | The README fleet table's tool counts drifting from `registry.json`.                                                                         |
| `check-registry-runtime.mjs`                 | `check:registry-runtime`                                 | `registry.json` tools and prompts differing from what each built server advertises (needs a build).                                         |
| `check-platform-facts.mjs`                   | `check:platform-facts`, `check:platform-facts:freshness` | The platform-facts ledger disagreeing with the code, or expired facts (`--freshness`).                                                      |
| `check-terraform-drift.mjs`                  | `check:terraform-drift`                                  | Terraform state drifting from live GCP (needs Terraform and credentials; scheduled).                                                        |
| `check-dv360-codegen-drift.mjs`              | `check:dv360-codegen-drift`                              | The committed dv360 schemas differing from Google's live Discovery document, reported against the pinned revision (network; scheduled).     |
| `check-dv360-api-version-watch.mjs`          | `check:dv360-api-version-watch`                          | Time to move dv360-mcp off its API version: a newer GA, a deprecation date on the pin, or the pin gone from Discovery (network; scheduled). |

### `generate/`: generators and sync scripts

The sync scripts and `generate-server-json.mjs` take `--check` (or have a `check:` alias) to verify without writing.

| Script                            | Alias                                             | What it writes                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate-meta-graph-spec.mjs`    | none; takes a codegen commit sha                  | meta-mcp's vendored Graph field lists (`tests/fixtures/graph-spec.json`), read from Meta's codegen with `gh`.                                                                                                                                                                                            |
| `generate-manifests.mjs`          | `generate:manifests`                              | `dist/cesteral-manifest.json` for every package with governed tools (needs a build).                                                                                                                                                                                                                     |
| `generate-client-configs.mjs`     | `generate:client-configs`, `check:client-configs` | The Claude Code and Codex configs and the client reference, from the `client` block of `registry.json`.                                                                                                                                                                                                  |
| `generate-server-json.mjs`        | `generate:registry`, `check:registry`             | Each package's MCP Registry `server.json`, from `registry.json` and `package.json`.                                                                                                                                                                                                                      |
| `sync-registry-tools.mjs`         | `sync:registry-tools`, `check:registry-tools`     | The tool lists in `registry.json`, from the tool definition files.                                                                                                                                                                                                                                       |
| `sync-registry-data.mjs`          | `sync:registry-data`                              | `packages/shared/src/utils/transport/registry-data.generated.ts`, run by `@cesteral/shared`'s `prebuild`.                                                                                                                                                                                                |
| `sync-untrusted-declarations.mjs` | `sync:untrusted-declarations`                     | `scripts/lib/untrusted-declarations.snapshot.json`; run after an intended `untrustedContent` change.                                                                                                                                                                                                     |
| `sync-tool-definition-hashes.mjs` | `sync:tool-definition-hashes`                     | `scripts/lib/tool-definition-hashes.snapshot.json`; run after an intended change to any tool's name, description, schemas or annotations.                                                                                                                                                                |
| `sync-verification-status.mjs`    | `sync:verification-status`                        | `docs/verification-status.md`, from each package's `verification.json`; run after editing a ledger (`sync:tool-definition-hashes` also runs it).                                                                                                                                                         |
| `generate-hash-diff-report.mjs`   | `generate:hash-diff-report`                       | The release's `docs/reviews/<yyyy-mm>-<release>-hash-diff.md` between two refs: moved hashes split governed / ungoverned, published verification demotions, version bumps. Prose is left as TODO comments (needs a build of the new ref).                                                                |
| `compare-behaviour.mjs`           | `compare:behaviour`                               | What the tools of two built checkouts send and answer for the same calls to simulated platforms, written to `--out`. Report only, sends nothing. See [comparing-releases.md](../docs/guides/comparing-releases.md).                                                                                      |
| `compare-releases.mjs`            | `compare:releases`                                | A JSON and markdown comparison of two refs, written to `--out`: changed definitions field by field, changed code behind an unmoved hash and the tools that reach it, live evidence, admission effects. Report only. Builds both refs. See [comparing-releases.md](../docs/guides/comparing-releases.md). |

### `lib/`, `__tests__/` and `scaffold/`

- `lib/` holds the modules the scripts share (server boot harness and fleet snapshot, manifest building, ledger and audit logic) and the repo-wide invariant tests that read every server, such as write-tool governance coverage and the script-path guard. Their allowlists and snapshots (`*.json`) live beside them.
- `__tests__/` holds the tests for the scripts in `check/`, for `ci-local.mjs`, `publish-all.sh` and `wait-for-npm-versions.mjs`, for the hash-diff report and the release comparison, and the pin on the release workflow's identity.
- `scaffold/` holds the logic behind `new-server.mjs` and `promote-server.mjs` and its tests.
- All three are run by `pnpm test:scripts` (Vitest, config in `vitest.config.scripts.ts`), which CI runs on every pull request. These tests read built servers, so run `pnpm run build` first.

#### Booting servers in the suite: use the fleet snapshot

A cold in-process boot of a server imports its whole `dist` graph, and every test file runs in its own worker, so a suite that boots its own servers pays that once per file: 316 boots per run before the snapshot, which is also what made the suite flake under load. Instead, vitest's `globalSetup` (`lib/fleet-snapshot-global-setup.mjs`) boots each server **once**, collects what any client can ask of it, and hands that to every test file:

```js
import { serverSnapshot, toolsOf } from "./fleet-snapshot-inject.mjs";

toolsOf("meta-mcp"); // the raw tools/list wire objects, `cesteral` annotations intact
serverSnapshot("meta-mcp"); // { serverVersion, instructions, capabilities, tools, prompts, resources, resourceTemplates }
```

- `prompts[].renders` holds each prompt rendered with its required arguments set to `"x"`, plus every argument set listed in `PROMPT_ARG_SETS` (`lib/fleet-snapshot.mjs`). A suite that needs a prompt rendered another way adds its argument set there; it does not boot a server.
- A snapshot is plain JSON shared by every file: read it, never mutate it.
- Running a single test file through `vitest.config.scripts.ts` still runs `globalSetup`, so it boots the whole fleet once first.

Boot a server yourself (`withServerClient` from `lib/boot-server.mjs`) only when the test must **drive** it or compare a fresh boot. Four suites do, one boot per server each:

| Suite                            | Why it cannot read the snapshot                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `tools-list-determinism.test`    | Compares a fresh boot with the snapshot's boot (another process): reading the snapshot twice proves nothing. |
| `untrusted-error-marker.test`    | Calls every tool with empty arguments to read the error results.                                             |
| `evals/tool-search-ranking.test` | Runs the corpus's queries against each server's live `*_search_tools`.                                       |
| `client-configs.test`            | Starts each server's `dist/index.js` over stdio with an empty environment to read the variables it asks for. |

`lib/cache-hints-probe.mjs` is run as a child process by the snapshot (once per server) to collect the 2026-07-28 cache hints: the SDK serves that era only through `createMcpHandler`, and a second in-process SDK copy would break it. `boot-server.test` boots `meta-mcp` once, to test the harness itself. `tools-list-determinism.test` is also what proves the snapshot is what a live boot returns, for every server.

## Deployment scripts

### 1. `init-gcp-project.sh`

Initializes a GCP project with all required resources and configurations.

**Usage:**

```bash
./scripts/init-gcp-project.sh <environment>
```

**Example:**

```bash
./scripts/init-gcp-project.sh dev
```

**What it does:**

- Enables required GCP APIs (Cloud Run, Secret Manager, etc.)
- Creates Artifact Registry repository for container images
- Creates GCS bucket for Terraform state with versioning
- Creates GCS bucket for build artifacts
- Creates the `terraform-deployer` service account and grants it its roles
- Grants the Cloud Build builder role to the Compute Engine default service account

**Prerequisites:**

- gcloud CLI installed and authenticated
- Project Owner or Editor role in the target GCP project
- `GCP_PROJECT_DEV` (or `GCP_PROJECT_PROD`) set to the project ID

### 2. `create-secrets.sh`

Interactively creates and populates Secret Manager secrets.

**Usage:**

```bash
./scripts/create-secrets.sh <environment>
```

**Example:**

```bash
./scripts/create-secrets.sh dev
```

**What it does:**

- Creates Secret Manager secrets for the full 13-server fleet
- Covers shared auth plus DBM/DV360/CM360 service-account JSON, Google Ads, SA360, TTD, Meta, LinkedIn, TikTok, Pinterest, Snapchat, Amazon DSP, and Microsoft Ads credentials
- Prompts for each secret value interactively
- Stores secrets securely in Secret Manager

**Prerequisites:**

- `init-gcp-project.sh` must be run first
- Have all API credentials ready before running

**Tips:**

- Generate JWT secret: `openssl rand -base64 32`
- You can re-run to update existing secrets

### 3. `deploy.sh`

Builds Docker images for all servers and deploys infrastructure using Terraform.

**Usage:**

```bash
./scripts/deploy.sh <environment> [--plan-only | --build-only] [--skip-build] [--image-tag <sha>] [--source-ref <ref>] [--rollback-from <record>]
```

**Examples:**

```bash
# Full deployment (build + deploy)
./scripts/deploy.sh dev

# Deploy images already in the registry: the current commit's SHA tag,
# or a named one (the run stops if any service lacks that tag)
./scripts/deploy.sh dev --skip-build
./scripts/deploy.sh dev --skip-build --image-tag 3ec83c7

# Only run Terraform plan (no apply)
./scripts/deploy.sh dev --plan-only

# Production deployment (requires confirmation)
./scripts/deploy.sh prod
```

**What it does:**

- Builds `linux/amd64` Docker images for every connector the environment runs: its tfvars' `connector_selection`, or every stable server in `registry.json` when unset (`node scripts/fleet.mjs selected <tfvars>`; `deployable` is the stable list) and pushes them to Artifact Registry, tagged with the git SHA only (a production build refuses an uncommitted tree)
- Initializes Terraform with `backend-<env>.conf` and runs a plan with `<env>.tfvars`; a tfvars entry for an undeclared variable fails the run
- Applies the plan (on `prod`, only after you confirm it)
- Checks each service's `/health`, rolls a failing service back to its previous revision, and prints the deployment summary

**Prerequisites:**

- Docker installed and running
- Terraform installed (>= 1.5.0)
- `init-gcp-project.sh` and `create-secrets.sh` must be run first
- `terraform/backend-<env>.conf` and `terraform/<env>.tfvars`, copied from the `.example` files and filled in (see [terraform/README.md](../terraform/README.md))

**Flags:**

- `--skip-build`: Skip Docker build and push; deploy the images already in the registry under the current commit's SHA, or under `--image-tag`. Every service must have that tag or the run stops before Terraform. `latest` and `<env>-latest` are refused: they follow whichever push came last
- `--image-tag <tag>`: With `--skip-build`, the tag to pin every service to (a git SHA as Cloud Build pushes it)
- `--plan-only` (alias `--preflight`): a preflight that changes nothing. It builds and pushes no image, never changes gcloud's active project (the project reaches gcloud through this process's environment), runs no `terraform import` and no apply, and plans with `-lock=false`. It needs the images to exist (the commit's SHA tag, or `--image-tag`) and stops if one is missing. Its only writes are the local deploy record and terraform's local `.terraform`
- `--source-ref <ref>`: Build from that ref in a temporary git worktree. The tag is that commit's 7-character SHA. Lets the tooling (this script, `terraform/`) come from a newer commit than the code shipped
- `--build-only`: Build, push and record digests, then stop before Terraform. A registry write, so its own authorisation
- `--rollback-from <record>`: Redeploy the previous images, by digest, that the record of a deploy lists (the digest is the serving revision's; a preflight or build record is refused)
- Every service is pinned to an image digest, never a tag. Each run writes `deploy-records/<env>-<tag>-<mode>-<time>.json` (gitignored): the digest of every service, the image it replaces (with its digest), and the outcome

## Deployment Workflow

One-time per environment: `init-gcp-project.sh`, then `create-secrets.sh`, then `deploy.sh`. After that, run `deploy.sh` for each change (`--skip-build --image-tag <sha>` if the images already exist). For production, run `./scripts/deploy.sh prod --plan-only` first, review the plan, then `./scripts/deploy.sh prod`, which asks for confirmation before applying.

## Alternative: Cloud Build

`cloudbuild.yaml` tests, builds, scans and pushes the images. It is build-only unless `_DEPLOY=true`, which needs a service account allowed to apply the Terraform stack; see [deployment-instructions.md](../docs/guides/deployment-instructions.md).

```bash
gcloud builds submit \
  --config=cloudbuild.yaml \
  --region=europe-west2 \
  --substitutions=_ENVIRONMENT=dev,SHORT_SHA=$(git rev-parse --short=8 HEAD) \
  --project=YOUR_GCP_PROJECT_DEV
```

## Troubleshooting

### Permission Denied

```bash
chmod +x scripts/*.sh
```

### gcloud not authenticated

```bash
gcloud auth login
gcloud auth application-default login
```

### Docker not running

```bash
# macOS/Windows
# Start Docker Desktop

# Linux
sudo systemctl start docker
```

### Terraform state locked

```bash
# If deployment failed mid-run
cd terraform
terraform force-unlock <LOCK_ID>
```

### Secret not found

```bash
# List secrets
gcloud secrets list --project=YOUR_GCP_PROJECT_DEV

# Re-run secret creation
./scripts/create-secrets.sh dev
```

## Manual Commands

### View Cloud Run services

```bash
for SERVICE in $(node scripts/fleet.mjs deployable); do
  gcloud run services describe "$SERVICE" \
    --region=europe-west2 \
    --project=YOUR_GCP_PROJECT_DEV
done
```

### View logs

```bash
gcloud logging read \
  'resource.type=cloud_run_revision AND resource.labels.service_name=~".*-mcp"' \
  --limit 50 \
  --project=YOUR_GCP_PROJECT_DEV
```

### Test health endpoints

```bash
for SERVICE in $(node scripts/fleet.mjs deployable); do
  SERVICE_URL=$(gcloud run services describe "$SERVICE" \
    --region=europe-west2 \
    --project=YOUR_GCP_PROJECT_DEV \
    --format='value(status.url)')
  curl "$SERVICE_URL/health"
done
```

## Security Notes

- Never commit secrets or sensitive values to git
- All secrets are stored in Secret Manager, not in code
- Service accounts follow principle of least privilege
- Production deployments require manual confirmation
- Terraform state is encrypted and versioned in GCS
