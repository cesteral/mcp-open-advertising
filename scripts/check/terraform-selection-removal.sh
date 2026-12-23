#!/usr/bin/env bash
# Proves, with no cloud access, that dropping a deployed connector from
# connector_selection is refused rather than planned as a destroy.
#
# It applies the whole development fleet against a MOCKED google provider, then
# plans with one connector removed. Terraform must refuse (prevent_destroy), and
# the refusal must name that connector's Cloud Run service.
#
#   scripts/check/terraform-selection-removal.sh
#
# Needs terraform >= 1.7 and a google provider that `terraform init -backend=false`
# can install. Nothing is applied anywhere real.
set -euo pipefail
cd "$(dirname "$0")/../../terraform"
terraform init -backend=false -input=false >/dev/null
set +e
OUT="$(terraform test -test-directory=tests-removal 2>&1)"
STATUS=$?
set -e
if [ "$STATUS" -eq 0 ]; then
  echo "FAIL: the plan that drops meta-mcp was accepted; it would destroy a deployed connector." >&2
  exit 1
fi
if ! grep -q 'Instance cannot be destroyed' <<<"$OUT" ||
  ! grep -q 'meta-mcp"\].google_cloud_run_v2_service.mcp_server' <<<"$OUT"; then
  echo "FAIL: the plan failed, but not by refusing to destroy meta-mcp's Cloud Run service:" >&2
  echo "$OUT" >&2
  exit 1
fi
echo "ok: removing a deployed connector from connector_selection is refused (prevent_destroy)."
