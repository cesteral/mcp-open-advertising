#!/bin/bash
#
# Build, pin and deploy the hosted connector fleet.
#
#   deploy.sh <dev|prod> [--plan-only | --build-only] [--skip-build] [--image-tag <tag>]
#                        [--source-ref <git-ref>] [--rollback-from <record>]
#
# Every service is pinned to an image DIGEST, never a tag. The digest of each
# service, and the image it replaces, is written to a deploy record
# (deploy-records/<env>-<tag>-<mode>-<time>.json, gitignored) so a rollback
# names exactly what ran before.
#
# --plan-only is a preflight and changes nothing, locally or in the cloud: it
# builds and pushes no image, never touches docker's config, never changes
# gcloud's active project (the project is passed through the environment of
# this process only), runs no terraform import and no apply, plans with
# -lock=false, and writes its plan under a temp directory. It needs images that
# already exist (the source commit's SHA tag, or --image-tag) and stops
# if one is missing. Its only writes are the local deploy record and
# terraform's local .terraform directory (terraform init).
#
# --build-only builds, pushes and records the digests, then stops before
# Terraform. It writes to the registry (and docker's config), so it is its own
# authorisation, apart from the preflight and the deploy.
#
# --source-ref builds from that ref in a temporary git worktree, so the deploy
# tooling (this script, terraform/) can come from a newer commit than the code
# being shipped, for example a release tag that predates the tooling.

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

USAGE="Usage: $0 <dev|prod> [--plan-only | --build-only] [--skip-build] [--image-tag <tag>] [--source-ref <git-ref>] [--rollback-from <record>]"

if [ -z "${1:-}" ]; then
  print_error "$USAGE"
  exit 1
fi

ENVIRONMENT=$1
SKIP_BUILD=false
PLAN_ONLY=false
BUILD_ONLY=false
IMAGE_TAG_OVERRIDE=""
SOURCE_REF=""
ROLLBACK_FROM=""
shift

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=true ;;
    --plan-only | --preflight) PLAN_ONLY=true ;;
    --build-only) BUILD_ONLY=true ;;
    --image-tag | --source-ref | --rollback-from)
      FLAG="$1"
      VALUE="${2:-}"
      if [ -z "$VALUE" ]; then
        print_error "$FLAG needs a value"
        exit 1
      fi
      case "$FLAG" in
        --image-tag) IMAGE_TAG_OVERRIDE="$VALUE" ;;
        --source-ref) SOURCE_REF="$VALUE" ;;
        --rollback-from) ROLLBACK_FROM="$VALUE" ;;
      esac
      shift
      ;;
    *)
      print_error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

if [ "$BUILD_ONLY" = true ] && { [ "$PLAN_ONLY" = true ] || [ "$SKIP_BUILD" = true ] || [ -n "$ROLLBACK_FROM" ] || [ -n "$IMAGE_TAG_OVERRIDE" ]; }; then
  print_error "--build-only builds and pushes, then stops. Do not combine it with --plan-only, --skip-build, --image-tag or --rollback-from."
  exit 1
fi

# --plan-only never builds: it checks images that already exist.
if [ "$PLAN_ONLY" = true ]; then
  SKIP_BUILD=true
fi

if [ -n "$ROLLBACK_FROM" ]; then
  if [ -n "$IMAGE_TAG_OVERRIDE" ] || [ -n "$SOURCE_REF" ] || { [ "$SKIP_BUILD" = true ] && [ "$PLAN_ONLY" = false ]; }; then
    print_error "--rollback-from names the images itself; do not combine it with --skip-build, --image-tag or --source-ref."
    exit 1
  fi
  SKIP_BUILD=true
fi

if [ -n "$IMAGE_TAG_OVERRIDE" ] && [ "$SKIP_BUILD" = false ]; then
  print_error "--image-tag only applies with --skip-build or --plan-only. A build is tagged with the SHA of the commit it was built from."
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
REGISTRY="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The connectors this environment provisions: its tfvars' connector_selection (the
# same line Terraform reads), or every stable server from registry.json when it is
# unset, as in the development fleet (scripts/fleet.mjs selected). Production must
# set it. The stable list is scripts/fleet.mjs deployable; experimental servers are never deployed. Captured before splitting so
# `set -e` stops the script if the lookup fails. An empty selection is valid: it
# builds and deploys nothing and lets Terraform plan the (empty) fleet.
TFVARS_FILE="$REPO_ROOT/terraform/${ENVIRONMENT}.tfvars"
if [ -f "$TFVARS_FILE" ]; then
  if [ "$ENVIRONMENT" = "prod" ]; then
    SERVER_LIST="$(node "$REPO_ROOT/scripts/fleet.mjs" selected "$TFVARS_FILE" --require)"
  else
    SERVER_LIST="$(node "$REPO_ROOT/scripts/fleet.mjs" selected "$TFVARS_FILE")"
  fi
elif [ "$ENVIRONMENT" = "prod" ]; then
  print_error "terraform/prod.tfvars is missing, so the connector selection cannot be read."
  exit 1
else
  SERVER_LIST="$(node "$REPO_ROOT/scripts/fleet.mjs" deployable)"
fi
# shellcheck disable=SC2206 # package names contain no spaces or globs
SERVERS=($SERVER_LIST)

TF_TMP="$(mktemp -d)"
WORKTREE=""
cleanup() {
  if [ -n "$WORKTREE" ]; then
    git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true
  fi
  rm -rf "$TF_TMP"
}
trap cleanup EXIT

# gcloud's active project is left alone (it is the user's, shared by every
# shell). This process and its children get the project through the
# environment instead.
export CLOUDSDK_CORE_PROJECT="$PROJECT_ID"

# The commit whose code is shipped. --source-ref names it (a tag, a SHA); the
# default is the checkout. The tag a build gets is that commit's 7-character
# SHA, the same as Cloud Build's SHORT_SHA.
if [ -n "$SOURCE_REF" ]; then
  SOURCE_FULL="$(git -C "$REPO_ROOT" rev-parse --verify "${SOURCE_REF}^{commit}" 2>/dev/null || true)"
  if [ -z "$SOURCE_FULL" ]; then
    print_error "--source-ref ${SOURCE_REF} is not a commit in this repository. Fetch it first (git fetch origin tag ${SOURCE_REF})."
    exit 1
  fi
else
  SOURCE_FULL="$(git -C "$REPO_ROOT" rev-parse --verify HEAD 2>/dev/null || echo "")"
fi
if [ -n "$SOURCE_FULL" ]; then
  SOURCE_SHA="$(git -C "$REPO_ROOT" rev-parse --short=7 "$SOURCE_FULL")"
else
  SOURCE_SHA="local"
fi

# The tag the existing images are found under. A build tags what it built with
# SOURCE_SHA. --skip-build and --plan-only deploy images that already exist,
# so the tag defaults to SOURCE_SHA or is given with --image-tag. Never a
# mutable tag: the registry's `latest` and Cloud Build's `<env>-latest` follow
# whichever push was last, and a deploy pinned to one can silently redeploy an
# old build (the fleet stayed on a 24 Nov image that way).
IMAGE_TAG_REF="${IMAGE_TAG_OVERRIDE:-$SOURCE_SHA}"
if [ -n "$ROLLBACK_FROM" ]; then
  IMAGE_TAG_REF="rollback"
fi
case "$IMAGE_TAG_REF" in
  latest | *-latest)
    print_error "Refusing to pin services to the mutable tag '${IMAGE_TAG_REF}'. Pass --image-tag <git-sha> naming the build to deploy."
    exit 1
    ;;
esac
if [ "$SKIP_BUILD" = true ] && [ "$IMAGE_TAG_REF" = "local" ]; then
  print_error "This needs a tag to deploy, and this is not a git checkout. Pass --image-tag <git-sha>."
  exit 1
fi

MODE="deploy"
[ "$PLAN_ONLY" = true ] && MODE="preflight"
[ "$BUILD_ONLY" = true ] && MODE="build"
print_info "Mode: $MODE"
print_info "Environment: $ENVIRONMENT"
print_info "Project ID: $PROJECT_ID (this process only; gcloud's active project is not changed)"
print_info "Servers: ${SERVERS[*]:-(none selected)}"
print_info "Image tag: $IMAGE_TAG_REF"

# $TF_TMP/refs/<server>: the digest reference each service is pinned to.
# $TF_TMP/previous/<server>: the image the service runs now (may be empty).
mkdir -p "$TF_TMP/refs" "$TF_TMP/previous"

resolve_digest() {
  gcloud artifacts docker images describe "$1" --format='value(image_summary.digest)' 2>/dev/null || true
}
valid_digest() {
  [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]]
}

if [ -n "$ROLLBACK_FROM" ]; then
  [ -f "$ROLLBACK_FROM" ] || { print_error "No such deploy record: $ROLLBACK_FROM"; exit 1; }
  # Only a deploy's own record: its `previous` was read right before the apply.
  # A preflight's goes stale as soon as anything deploys after it.
  RECORD_MODE="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).mode??""))}catch{}' "$ROLLBACK_FROM")"
  if [ "$RECORD_MODE" != "deploy" ]; then
    print_error "${ROLLBACK_FROM} is a '${RECORD_MODE:-unreadable}' record. Roll back from the record of the deploy being undone (mode deploy)."
    exit 1
  fi
  print_step "Reading the images to restore from ${ROLLBACK_FROM}..."
  MISSING="$(node -e '
    const fs = require("fs");
    const [record, dir, ...servers] = process.argv.slice(1);
    const prev = JSON.parse(fs.readFileSync(record, "utf8")).previous ?? {};
    const missing = [];
    for (const s of servers) {
      const ref = prev[s]?.digestRef;
      if (typeof ref === "string" && /@sha256:[0-9a-f]{64}$/.test(ref)) fs.writeFileSync(`${dir}/${s}`, ref);
      else missing.push(s);
    }
    process.stdout.write(missing.join(" "));
  ' "$ROLLBACK_FROM" "$TF_TMP/refs" ${SERVERS[@]+"${SERVERS[@]}"})"
  if [ -n "$MISSING" ]; then
    print_error "The record names no previous image by digest for: ${MISSING}. Roll those back by hand (see docs/runbooks/hosted-fleet-release.md)."
    exit 1
  fi
  for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
    REF="$(cat "$TF_TMP/refs/$SERVER")"
    if [ -z "$(resolve_digest "$REF")" ]; then
      print_error "The image ${REF} is no longer in the registry."
      exit 1
    fi
    print_info "${SERVER} -> ${REF##*@}"
  done
elif [ "$SKIP_BUILD" = false ]; then
  BUILD_DIR="$REPO_ROOT"
  if [ -n "$SOURCE_REF" ]; then
    print_step "Checking out ${SOURCE_REF} (${SOURCE_SHA}) into a temporary worktree..."
    WORKTREE="$TF_TMP/source"
    git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$SOURCE_FULL" >/dev/null
    BUILD_DIR="$WORKTREE"
  else
    # The SHA tag claims "this is the code at that commit"; a dirty tree makes
    # it a lie that a later --skip-build or rollback would trust.
    if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
      if [ "$ENVIRONMENT" = "prod" ]; then
        print_error "The working tree has uncommitted changes, so a ${SOURCE_SHA} image would not match that commit. Commit or stash first."
        exit 1
      fi
      print_warn "The working tree has uncommitted changes; the ${SOURCE_SHA} image will not match that commit."
    fi
  fi
  for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
    if [ ! -d "$BUILD_DIR/packages/$SERVER" ]; then
      print_error "${SOURCE_REF:-This checkout} (${SOURCE_SHA}) has no packages/${SERVER}; it cannot be built from there."
      exit 1
    fi
  done

  print_step "Configuring Docker for Artifact Registry..."
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

  for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
    IMAGE_TAG="${REGISTRY}/${SERVER}:${SOURCE_SHA}"
    print_step "Building and pushing ${SERVER}..."
    # --platform linux/amd64 is REQUIRED: Cloud Run runs amd64, and `docker build`
    # defaults to the host arch — on an Apple Silicon (arm64) machine an
    # unqualified build produces arm64 images that fail on Cloud Run with
    # "exec format error". On arm64 hosts this builds under emulation (slower).
    (cd "$BUILD_DIR" && docker build --platform linux/amd64 -t "$IMAGE_TAG" --build-arg "SERVER_NAME=${SERVER}" -f Dockerfile .)
    docker push "$IMAGE_TAG"
    DIGEST="$(resolve_digest "$IMAGE_TAG")"
    if ! valid_digest "$DIGEST"; then
      print_error "Could not read the digest of the pushed image ${IMAGE_TAG}."
      exit 1
    fi
    echo -n "${REGISTRY}/${SERVER}@${DIGEST}" >"$TF_TMP/refs/$SERVER"
    print_info "${SERVER}:${SOURCE_SHA} -> ${DIGEST}"
  done
else
  print_step "Checking the images tagged ${IMAGE_TAG_REF} exist..."
  MISSING=""
  for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
    DIGEST="$(resolve_digest "${REGISTRY}/${SERVER}:${IMAGE_TAG_REF}")"
    if valid_digest "$DIGEST"; then
      echo -n "${REGISTRY}/${SERVER}@${DIGEST}" >"$TF_TMP/refs/$SERVER"
      print_info "${SERVER}:${IMAGE_TAG_REF} -> ${DIGEST}"
    else
      MISSING="$MISSING $SERVER"
    fi
  done
  if [ -n "$MISSING" ]; then
    print_error "No image tagged ${IMAGE_TAG_REF} for:${MISSING}. Build and push them first (run without --skip-build or --plan-only)."
    exit 1
  fi
fi

# What each service serves now, for the record (read-only). Built from the
# service's traffic allocation: the revisions that really take traffic, their
# share, and the digest each runs (read from the revision, never by resolving a
# tag today: Cloud Run fixes a tag to a digest when a revision is created, and
# Cloud Build moves `<env>-latest` on every build). The latest ready revision is
# recorded beside it, not used as a stand-in, because it is not always the one
# serving. A split or a missing digest leaves digestRef empty, and --rollback-from
# then refuses that service. $TF_TMP/previous/<server>.json holds the record.
for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
  SVC_JSON="$TF_TMP/previous/$SERVER.service.json"
  REV_DIR="$TF_TMP/previous/$SERVER.revisions"
  mkdir -p "$REV_DIR"
  gcloud run services describe "$SERVER" --region "$REGION" --format=json >"$SVC_JSON" 2>/dev/null || echo '{}' >"$SVC_JSON"
  for REVISION in $(node "$REPO_ROOT/scripts/lib/serving-revisions.mjs" traffic "$SVC_JSON"); do
    gcloud run revisions describe "$REVISION" --region "$REGION" --format=json >"$REV_DIR/$REVISION.json" 2>/dev/null || echo '{}' >"$REV_DIR/$REVISION.json"
  done
  node "$REPO_ROOT/scripts/lib/serving-revisions.mjs" assemble "$SVC_JSON" "$REV_DIR" >"$TF_TMP/previous/$SERVER.json"
done
node -e '
  const fs = require("fs");
  const [dir, ...servers] = process.argv.slice(1);
  const all = {};
  for (const s of servers) all[s] = JSON.parse(fs.readFileSync(`${dir}/${s}.json`, "utf8"));
  fs.writeFileSync(`${dir}/all.json`, JSON.stringify(all));
' "$TF_TMP/previous" ${SERVERS[@]+"${SERVERS[@]}"}
print_step "Serving revisions, traffic and digests (what a rollback returns to):"
node "$REPO_ROOT/scripts/lib/serving-revisions.mjs" summary "$TF_TMP/previous/all.json"

# Write the deploy record (local file). Status is updated after an apply.
RECORD_DIR="${DEPLOY_RECORD_DIR:-$REPO_ROOT/deploy-records}"
mkdir -p "$RECORD_DIR"
RECORD_FILE="$RECORD_DIR/${ENVIRONMENT}-${IMAGE_TAG_REF}-${MODE}-$(date -u +%Y%m%dT%H%M%SZ).json"
write_record() {
  node -e '
    const fs = require("fs");
    const [file, tmp, status, mode, env, tag, sha, ref, ...servers] = process.argv.slice(1);
    const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
    const images = {}, previous = {};
    for (const s of servers) {
      const digestRef = read(`${tmp}/refs/${s}`);
      images[s] = { digestRef, digest: digestRef.split("@")[1] ?? "" };
      try { previous[s] = JSON.parse(read(`${tmp}/previous/${s}.json`)); } catch { previous[s] = { digestRef: "", note: "unreadable" }; }
    }
    fs.writeFileSync(file, JSON.stringify({
      environment: env, mode, status, tag, sourceSha: sha, sourceRef: ref || null,
      recordedAt: new Date().toISOString(), images, previous,
    }, null, 2) + "\n");
  ' "$RECORD_FILE" "$TF_TMP" "$1" "$MODE" "$ENVIRONMENT" "$IMAGE_TAG_REF" "$SOURCE_SHA" "$SOURCE_REF" ${SERVERS[@]+"${SERVERS[@]}"}
}
write_record "planned"
print_info "Deploy record: $RECORD_FILE"

if [ "$BUILD_ONLY" = true ]; then
  write_record "built"
  print_info "Built and pushed ${IMAGE_TAG_REF}. Nothing was planned or deployed."
  exit 0
fi

cd "$REPO_ROOT/terraform"

print_step "Initializing Terraform..."
terraform init -backend-config="backend-${ENVIRONMENT}.conf" -reconfigure

TF_ARGS=(
  # Pin the repo name to the one this script (and init-gcp-project.sh)
  # actually pushes to, so a stray tfvars value can't point Cloud Run at
  # images that were never built.
  -var="artifact_registry_repo_name=${REPO_NAME}"
  -var-file="${ENVIRONMENT}.tfvars"
)
# The mcp_images map (keyed by package) as a var file: every image by digest.
# It comes after the tfvars, so these images win over any set there.
node -e '
  const fs = require("fs");
  const [file, dir, ...servers] = process.argv.slice(1);
  const images = Object.fromEntries(servers.map((s) => [s, fs.readFileSync(`${dir}/${s}`, "utf8")]));
  fs.writeFileSync(file, JSON.stringify({ mcp_images: images }));
' "$TF_TMP/mcp-images.tfvars.json" "$TF_TMP/refs" ${SERVERS[@]+"${SERVERS[@]}"}
TF_ARGS+=(-var-file="$TF_TMP/mcp-images.tfvars.json")

# First-apply guard: init-gcp-project.sh creates the Artifact Registry repo
# via gcloud (it must exist before this script can push images), but the repo
# is also declared as a terraform resource. On a fresh state the apply would
# fail with 409 already-exists — import the pre-existing repo once, after
# which terraform owns it (cleanup policies, labels). A preflight never writes
# state: it says what a deploy would do.
# Read the state list into a variable and grep that, never `state list | grep -q`:
# with `set -o pipefail`, grep -q exits at the first match, terraform then gets a
# broken pipe, the pipeline reports failure, and the guard wrongly concludes the
# repo is not in state (the import then fails: "already managed by Terraform").
# `|| true` keeps the fresh-state case working, where there is nothing to list.
STATE_RESOURCES="$(terraform state list 2>/dev/null || true)"
if ! grep -q '^google_artifact_registry_repository\.container_repo$' <<<"$STATE_RESOURCES"; then
  if gcloud artifacts repositories describe "$REPO_NAME" --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1; then
    if [ "$PLAN_ONLY" = true ]; then
      print_warn "The Artifact Registry repo is not in Terraform state. A real deploy would import it; the preflight does not."
    else
      print_step "Importing pre-existing Artifact Registry repo into Terraform state..."
      terraform import "${TF_ARGS[@]}" \
        google_artifact_registry_repository.container_repo \
        "projects/${PROJECT_ID}/locations/${REGION}/repositories/${REPO_NAME}"
    fi
  fi
fi

print_step "Running Terraform plan..."
PLAN_FLAGS=(-out="$TF_TMP/tfplan")
if [ "$PLAN_ONLY" = true ]; then
  # No state lock: a preflight must not write the lock object, and must not
  # block (or be blocked by) a real apply.
  PLAN_FLAGS+=(-lock=false)
fi
terraform plan "${TF_ARGS[@]}" "${PLAN_FLAGS[@]}" 2>&1 | tee "$TF_TMP/plan.log"
# Terraform only warns when a tfvars file sets a variable that does not exist,
# so a renamed variable would otherwise fall back to its default unnoticed.
if grep -q 'undeclared variable' "$TF_TMP/plan.log"; then
  print_error "${ENVIRONMENT}.tfvars sets variables Terraform does not declare (see the warning above). Fix the tfvars before deploying."
  exit 1
fi

if [ "$PLAN_ONLY" = true ]; then
  print_warn "Preflight only: nothing was built, pushed, imported, applied or deployed."
  print_info "Deploy record: $RECORD_FILE"
  exit 0
fi

if [ "$ENVIRONMENT" = "prod" ]; then
  print_warn "You are about to deploy to PRODUCTION"
  print_step "Reviewing Terraform plan..."
  terraform show "$TF_TMP/tfplan"
  echo ""
  read -r -p "Review the plan above. Proceed with apply? (yes/no): " confirm
  if [ "$confirm" != "yes" ]; then
    print_error "Deployment cancelled"
    exit 1
  fi
fi

print_step "Applying Terraform configuration..."
terraform apply "$TF_TMP/tfplan"
write_record "applied"

print_step "Running post-deploy health checks..."
# When allow_unauthenticated=false, Cloud Run IAM rejects bare requests with
# 401/403 before the app answers, so the probe presents the deployer's
# identity token (project owners/run.admins hold run.routes.invoke).
IDENTITY_TOKEN=$(gcloud auth print-identity-token 2>/dev/null || echo "")
FAILED_SERVICES=""
SERVICE_URLS_JSON=$(terraform output -json service_urls 2>/dev/null || echo "{}")
for SERVER in ${SERVERS[@]+"${SERVERS[@]}"}; do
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
  write_record "applied-health-check-failed"
  print_error "Deployment failed. Rolled back:$FAILED_SERVICES"
  exit 1
fi

print_info "Deployment complete"
terraform output deployment_info
