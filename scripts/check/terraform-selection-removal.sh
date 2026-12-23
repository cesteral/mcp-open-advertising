#!/usr/bin/env bash
# Proves, with no cloud access, that dropping a deployed connector from
# connector_selection is refused rather than planned as a destroy.
#
#   scripts/check/terraform-selection-removal.sh
#
# Three checks against a MOCKED google provider (nothing real is touched), each
# on a temporary copy of terraform/:
#   control  apply the development fleet, then plan with NOTHING dropped: that plan must pass.
#   guarded  the same, with meta-mcp dropped: that plan must fail with "Instance cannot be
#            destroyed" naming a meta-mcp resource.
#   service  as guarded, but with prevent_destroy removed from the service account and the
#            secrets, so only the Cloud Run service's own guard is left: the plan must still
#            fail, naming meta-mcp's Cloud Run service.
# `terraform test` always tears its applied state down at the end, which prevent_destroy
# refuses; only the "run ..." lines before "tearing down" are read, never the teardown.
# Needs terraform >= 1.7 and a google provider that `terraform init -backend=false` can install.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# $1 test directory, $2 whether to strip the other guards (yes|no)
run_case() {
  local base="$WORK/$1-$2"
  local dir="$base/terraform"
  mkdir -p "$dir"
  cp -R "$ROOT/terraform/." "$dir/"
  cp "$ROOT/registry.json" "$base/registry.json" # main.tf reads ../registry.json
  rm -rf "$dir/.terraform"
  if [ "$2" = yes ]; then
    # Keep only the guard in the Cloud Run service block (the last one in the file).
    python3 - "$dir/modules/mcp-service/main.tf" <<'PY'
import sys
p = sys.argv[1]
lines = open(p).read().split("\n")
idx = [i for i, l in enumerate(lines) if "prevent_destroy = true" in l]
for i in idx[:-1]:
    lines[i] = lines[i].replace("prevent_destroy = true", "prevent_destroy = false")
open(p, "w").write("\n".join(lines))
PY
  fi
  (cd "$dir" && terraform init -backend=false -input=false >/dev/null)
  set +e
  (cd "$dir" && terraform test -test-directory="$1" 2>&1) | sed 's/\x1b\[[0-9;]*m//g' >"$dir/out.txt"
  set -e
  # Everything before the teardown banner.
  sed '/tearing down/,$d' "$dir/out.txt" >"$dir/before-teardown.txt"
  echo "$dir/before-teardown.txt"
}

fail() { echo "FAIL: $*" >&2; exit 1; }

CONTROL="$(run_case tests-removal-control no)"
grep -q 'run "drop_one_connector"... pass' "$CONTROL" ||
  fail "the control plan (nothing dropped) did not pass, so this check cannot tell a refusal from a broken setup:
$(cat "$CONTROL")"

GUARDED="$(run_case tests-removal no)"
grep -q 'run "drop_one_connector"... fail' "$GUARDED" || fail "dropping meta-mcp was not refused"
grep -q 'Instance cannot be destroyed' "$GUARDED" || fail "the refusal is not a prevent_destroy refusal"
grep -q 'module.mcp_service\["meta-mcp"\]' "$GUARDED" || fail "the refusal does not name a meta-mcp resource"

SERVICE="$(run_case tests-removal yes)"
grep -q 'run "drop_one_connector"... fail' "$SERVICE" || fail "with only the service guard left, dropping meta-mcp was not refused"
grep -q 'Instance cannot be destroyed' "$SERVICE" || fail "the service-only refusal is not a prevent_destroy refusal"
grep -q 'meta-mcp"\]\.google_cloud_run_v2_service\.mcp_server' "$SERVICE" ||
  fail "the Cloud Run service's own guard did not refuse the removal"

echo "ok: control passes; dropping a deployed connector is refused, and the Cloud Run service guard refuses it alone."
