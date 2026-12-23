#!/bin/bash

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

print_info() { echo -e "${GREEN}[INFO]${NC} $1"; }
print_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
print_error() { echo -e "${RED}[ERROR]${NC} $1"; }
print_step() { echo -e "${BLUE}[STEP]${NC} $1"; }

if [ -z "${1:-}" ]; then
  print_error "Usage: $0 <environment> [--skip-build [--image-tag <tag>]] [--plan-only]"
  exit 1
fi

ENVIRONMENT=$1
SKIP_BUILD=false
PLAN_ONLY=false
IMAGE_TAG_OVERRIDE=""
shift

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=true ;;
    --plan-only) PLAN_ONLY=true ;;
    --image-tag)
      IMAGE_TAG_OVERRIDE="${2:-}"
      if [ -z "$IMAGE_TAG_OVERRIDE" ]; then
        print_error "--image-tag needs a value"
        exit 1
      fi
      shift
      ;;
    *)
      print_error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

if [ -n "$IMAGE_TAG_OVERRIDE" ] && [ "$SKIP_BUILD" = false ]; then
  print_error "--image-tag only applies with --skip-build. A build is always tagged with the git SHA it was built from."
  exit 1
fi

case "$ENVIRONMENT" in
  dev) PROJECT_ID="${GCP_PROJECT_DEV:?Set GCP_PROJECT_DEV to your dev GCP project ID}" ;;
  prod) PROJECT_ID="${GCP_PROJECT_PROD:?Set GCP_PROJECT_PROD to your prod GCP project ID}" ;;
  *)
    print_error "Invalid environment: $ENVIRONMENT. Must be dev or prod."
    exit 1
    ;;
esac

REGION="europe-west2"
REPO_NAME="cesteral"
GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "local")
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The stable servers come from registry.json (scripts/fleet.mjs deployable;
# experimental servers are never published or deployed). Captured
# before splitting so `set -e` stops the script if the lookup fails.
SERVER_LIST="$(node "$REPO_ROOT/scripts/fleet.mjs" deployable)"
# shellcheck disable=SC2206 # package names contain no spaces or globs
SERVERS=($SERVER_LIST)

# The tag every service is pinned to. A build tags what it built with the git
# SHA. --skip-build deploys images that already exist, so it must name them:
# the tag defaults to the current commit's SHA, or is given with --image-tag.
# Never a mutable tag: the registry's `latest` and Cloud Build's
# `<env>-latest` follow whichever push was last, and a deploy pinned to one
# can silently redeploy an old build (the fleet stayed on a 24 Nov image
# that way).
IMAGE_TAG_REF="${IMAGE_TAG_OVERRIDE:-$GIT_SHA}"
case "$IMAGE_TAG_REF" in
  latest | *-latest)
    print_error "Refusing to pin services to the mutable tag '${IMAGE_TAG_REF}'. Pass --image-tag <git-sha> naming the build to deploy."
    exit 1
    ;;
esac
if [ "$SKIP_BUILD" = true ] && [ "$IMAGE_TAG_REF" = "local" ]; then
  print_error "--skip-build needs a tag to deploy, and this is not a git checkout. Pass --image-tag <git-sha>."
  exit 1
fi

print_info "Environment: $ENVIRONMENT"
print_info "Project ID: $PROJECT_ID"
print_info "Servers: ${SERVERS[*]}"
print_info "Image tag: $IMAGE_TAG_REF"

print_step "Setting active GCP project..."
gcloud config set project "$PROJECT_ID"

if [ "$SKIP_BUILD" = false ]; then
  # The SHA tag claims "this is the code at that commit"; a dirty tree makes it
  # a lie that a later --skip-build or rollback would trust.
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    if [ "$ENVIRONMENT" = "prod" ]; then
      print_error "The working tree has uncommitted changes, so a ${GIT_SHA} image would not match that commit. Commit or stash first."
      exit 1
    fi
    print_warn "The working tree has uncommitted changes; the ${GIT_SHA} image will not match that commit."
  fi
  print_step "Configuring Docker for Artifact Registry..."
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

  for SERVER in "${SERVERS[@]}"; do
    IMAGE_TAG="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVER}:${GIT_SHA}"
    print_step "Building and pushing ${SERVER}..."
    # --platform linux/amd64 is REQUIRED: Cloud Run runs amd64, and `docker build`
    # defaults to the host arch — on an Apple Silicon (arm64) machine an
    # unqualified build produces arm64 images that fail on Cloud Run with
    # "exec format error". On arm64 hosts this builds under emulation (slower).
    docker build --platform linux/amd64 -t "$IMAGE_TAG" --build-arg "SERVER_NAME=${SERVER}" -f Dockerfile .
    docker push "$IMAGE_TAG"
  done
else
  print_warn "Skipping Docker build: deploying existing images tagged ${IMAGE_TAG_REF}"
  # Every image must already be in the registry under that tag. Terraform would
  # otherwise plan happily and Cloud Run would fail the revision on apply.
  MISSING=""
  for SERVER in "${SERVERS[@]}"; do
    IMAGE_REF="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVER}:${IMAGE_TAG_REF}"
    DIGEST="$(gcloud artifacts docker images describe "$IMAGE_REF" --format='value(image_summary.digest)' 2>/dev/null || true)"
    if [ -z "$DIGEST" ]; then
      MISSING="$MISSING $SERVER"
    else
      print_info "${SERVER}:${IMAGE_TAG_REF} -> ${DIGEST}"
    fi
  done
  if [ -n "$MISSING" ]; then
    print_error "No image tagged ${IMAGE_TAG_REF} for:${MISSING}. Build and push them first (run without --skip-build from that commit)."
    exit 1
  fi
fi

cd terraform

print_step "Initializing Terraform..."
terraform init -backend-config="backend-${ENVIRONMENT}.conf" -reconfigure

TF_ARGS=(
  # Pin the repo name to the one this script (and init-gcp-project.sh)
  # actually pushes to, so a stray tfvars value can't point Cloud Run at
  # images that were never built.
  -var="artifact_registry_repo_name=${REPO_NAME}"
  -var-file="${ENVIRONMENT}.tfvars"
)
# The mcp_images map (keyed by package) as a var file. It comes after the
# tfvars, so these images win over any set there.
TF_TMP="$(mktemp -d)"
trap 'rm -rf "$TF_TMP"' EXIT
node -e '
  const [file, prefix, tag, ...servers] = process.argv.slice(1);
  const images = Object.fromEntries(servers.map((s) => [s, `${prefix}/${s}:${tag}`]));
  require("fs").writeFileSync(file, JSON.stringify({ mcp_images: images }));
' "$TF_TMP/mcp-images.tfvars.json" "${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}" "$IMAGE_TAG_REF" "${SERVERS[@]}"
TF_ARGS+=(-var-file="$TF_TMP/mcp-images.tfvars.json")

# First-apply guard: init-gcp-project.sh creates the Artifact Registry repo
# via gcloud (it must exist before this script can push images), but the repo
# is also declared as a terraform resource. On a fresh state the apply would
# fail with 409 already-exists — import the pre-existing repo once, after
# which terraform owns it (cleanup policies, labels).
# Read the state list into a variable and grep that, never `state list | grep -q`:
# with `set -o pipefail`, grep -q exits at the first match, terraform then gets a
# broken pipe, the pipeline reports failure, and the guard wrongly concludes the
# repo is not in state (the import then fails: "already managed by Terraform").
# `|| true` keeps the fresh-state case working, where there is nothing to list.
STATE_RESOURCES="$(terraform state list 2>/dev/null || true)"
if ! grep -q '^google_artifact_registry_repository\.container_repo$' <<<"$STATE_RESOURCES"; then
  if gcloud artifacts repositories describe "$REPO_NAME" --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1; then
    print_step "Importing pre-existing Artifact Registry repo into Terraform state..."
    terraform import "${TF_ARGS[@]}" \
      google_artifact_registry_repository.container_repo \
      "projects/${PROJECT_ID}/locations/${REGION}/repositories/${REPO_NAME}"
  fi
fi

print_step "Running Terraform plan..."
terraform plan "${TF_ARGS[@]}" -out=tfplan 2>&1 | tee "$TF_TMP/plan.log"
# Terraform only warns when a tfvars file sets a variable that does not exist,
# so a renamed variable would otherwise fall back to its default unnoticed.
if grep -q 'undeclared variable' "$TF_TMP/plan.log"; then
  print_error "${ENVIRONMENT}.tfvars sets variables Terraform does not declare (see the warning above). Fix the tfvars before deploying."
  exit 1
fi

if [ "$PLAN_ONLY" = true ]; then
  print_warn "Plan-only mode: Terraform changes not applied"
  exit 0
fi

if [ "$ENVIRONMENT" = "prod" ]; then
  print_warn "You are about to deploy to PRODUCTION"
  print_step "Reviewing Terraform plan..."
  terraform show tfplan
  echo ""
  read -r -p "Review the plan above. Proceed with apply? (yes/no): " confirm
  if [ "$confirm" != "yes" ]; then
    print_error "Deployment cancelled"
    exit 1
  fi
fi

print_step "Applying Terraform configuration..."
terraform apply tfplan

print_step "Running post-deploy health checks..."
# When allow_unauthenticated=false, Cloud Run IAM rejects bare requests with
# 401/403 before the app answers, so the probe presents the deployer's
# identity token (project owners/run.admins hold run.routes.invoke).
IDENTITY_TOKEN=$(gcloud auth print-identity-token 2>/dev/null || echo "")
FAILED_SERVICES=""
SERVICE_URLS_JSON=$(terraform output -json service_urls 2>/dev/null || echo "{}")
for SERVER in "${SERVERS[@]}"; do
  SERVER_URL=$(node -e 'process.stdout.write(JSON.parse(process.argv[1])[process.argv[2]] ?? "")' "$SERVICE_URLS_JSON" "$SERVER")
  if [ -z "$SERVER_URL" ]; then
    print_warn "Could not get URL for $SERVER"
    continue
  fi
  HEALTHY=false
  for i in $(seq 1 24); do
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$SERVER_URL/health")
    if [ "$HTTP_CODE" = "200" ]; then
      print_info "Health check passed for $SERVER"
      HEALTHY=true
      break
    fi
    if { [ "$HTTP_CODE" = "401" ] || [ "$HTTP_CODE" = "403" ]; } && [ -n "$IDENTITY_TOKEN" ]; then
      if curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $IDENTITY_TOKEN" "$SERVER_URL/health" | grep -q "200"; then
        print_info "Health check passed for $SERVER (authenticated — service requires Cloud Run IAM)"
        HEALTHY=true
        break
      fi
    fi
    sleep 5
  done
  if [ "$HEALTHY" != "true" ]; then
    print_error "Health check failed for $SERVER"
    FAILED_SERVICES="$FAILED_SERVICES $SERVER"
    PREV_REVISION=$(gcloud run revisions list \
      --service="$SERVER" \
      --region="$REGION" \
      --sort-by='~creationTimestamp' \
      --format='value(metadata.name)' \
      --limit=2 | tail -n1)
    if [ -n "$PREV_REVISION" ]; then
      gcloud run services update-traffic "$SERVER" \
        --region="$REGION" \
        --to-revisions="${PREV_REVISION}=100"
    fi
  fi
done

if [ -n "$FAILED_SERVICES" ]; then
  print_error "Deployment failed. Rolled back:$FAILED_SERVICES"
  exit 1
fi

print_info "Deployment complete"
terraform output deployment_info
