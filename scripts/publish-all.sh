#!/usr/bin/env bash
# Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
# Publishes all Cesteral MCP packages to npm and the official MCP Registry.
#
# Usage:
#   ./scripts/publish-all.sh              # Publish everything (npm + MCP Registry)
#   ./scripts/publish-all.sh --npm-only   # Publish to npm only
#   ./scripts/publish-all.sh --registry-only  # Publish to the MCP Registry only
#   ./scripts/publish-all.sh --dry-run    # Show what would be published without doing it

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

DRY_RUN=false
NPM_ONLY=false
REGISTRY_ONLY=false
PROVENANCE=false
CONTRACTS_ONLY=false
SKIP_NPM_WAIT=false

for arg in "$@"; do
  case "$arg" in
    --dry-run)    DRY_RUN=true ;;
    --npm-only)   NPM_ONLY=true ;;
    --registry-only) REGISTRY_ONLY=true ;;
    --provenance) PROVENANCE=true ;;
    --contracts-only) CONTRACTS_ONLY=true ;;
    --skip-npm-wait) SKIP_NPM_WAIT=true ;;
    --help|-h)
      echo "Usage: $0 [--dry-run] [--npm-only | --registry-only [--skip-npm-wait]] [--provenance] [--contracts-only]"
      echo "  --dry-run         Show what would be published without doing it"
      echo "  --npm-only        Skip MCP Registry publishing"
      echo "  --registry-only   Publish to the MCP Registry ONLY: no build, no npm"
      echo "                    credentials needed. The release workflow runs this"
      echo "                    as its own step so the downloaded mcp-publisher"
      echo "                    binary never runs with the npm token (#299). The"
      echo "                    packages must already be on npm."
      echo "  --skip-npm-wait   With --registry-only: do not wait for npm first. release.yml"
      echo "                    waits once, before the Registry login, and passes this so"
      echo "                    the Registry JWT (~10 min) is not spent polling npm again."
      echo "  --provenance      Publish npm packages with build provenance attestation"
      echo "  --contracts-only  Publish ONLY the two contract libraries, then stop."
      echo "                    Used by the 'contract-v*' release lane so a"
      echo "                    canonicalization or schema fix can ship without"
      echo "                    waiting on a full fleet release. In this mode an"
      echo "                    already-published version is tolerated, but a run that"
      echo "                    publishes neither library fails (a no-op release)."
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg"
      exit 1
      ;;
  esac
done

if [ "$SKIP_NPM_WAIT" = true ] && [ "$REGISTRY_ONLY" = false ]; then
  echo "--skip-npm-wait only applies to --registry-only"
  exit 1
fi

if [ "$REGISTRY_ONLY" = true ] && { [ "$NPM_ONLY" = true ] || [ "$CONTRACTS_ONLY" = true ]; }; then
  echo "--registry-only cannot be combined with --npm-only or --contracts-only"
  exit 1
fi

# The stable servers come from registry.json (scripts/fleet.mjs deployable;
# experimental servers are never published or deployed). Captured
# before splitting so `set -e` stops the script if the lookup fails.
SERVER_LIST="$(node "$REPO_ROOT/scripts/fleet.mjs" deployable)"
# shellcheck disable=SC2206 # package names contain no spaces or globs
SERVERS=($SERVER_LIST)

log() { echo "==> $*"; }
err() { echo "ERROR: $*" >&2; exit 1; }

# --- Pre-flight checks ---
log "Running pre-flight checks..."

command -v pnpm >/dev/null 2>&1 || err "pnpm is not installed"
command -v npm >/dev/null 2>&1 || err "npm is not installed (required for whoami check)"
command -v node >/dev/null 2>&1 || err "node is not installed (required for tarball inspection)"
# Auth is only needed for a real publish. Gating it on !DRY_RUN (matching the
# mcp-publisher check below) is what makes `--dry-run` usable as the preview it
# is documented to be — otherwise you cannot rehearse a release without first
# holding credentials for it.
if [ "$DRY_RUN" = false ] && [ "$REGISTRY_ONLY" = false ]; then
  npm whoami >/dev/null 2>&1 || err "Not logged in to npm. Run: npm login"
fi

# `--contracts-only` never reaches the MCP Registry step — neither contract
# library is an MCP server — so it must not demand the publisher binary either.
# Requiring a tool the lane provably never invokes turned the contracts-only
# release into a hard failure in CI, where `release-contracts` deliberately does
# not install mcp-publisher. The local `--dry-run --contracts-only` rehearsal
# could not catch it: DRY_RUN=true already skipped this check.
if [ "$NPM_ONLY" = false ] && [ "$DRY_RUN" = false ] && [ "$CONTRACTS_ONLY" = false ]; then
  command -v mcp-publisher >/dev/null 2>&1 || err "mcp-publisher is not installed. Run: brew install mcp-publisher"
fi

# --- Publish to MCP Registry ---
# mcp-publisher resolves the npm tarball during publish, so this only makes
# sense once every npm publish has succeeded or was tolerable.
#
# Like the npm side, a "version already published" response is tolerable, not
# a failure: only servers whose version changed have anything to publish, so a
# routine release re-runs the whole loop and most servers are already live.
# The MCP Registry returns HTTP 400 with `cannot publish duplicate version`
# for that case — positively identify it (mirroring the npm conflict regex)
# and continue. Every other non-zero exit (expired JWT, network, validation)
# stays a hard failure. Without this, the first release after the initial
# publish always exits non-zero on the unchanged servers — defeating the
# documented idempotency of a re-run.
#
# The Registry validates each server against npm, and a version npm has just
# accepted can take a while to appear there (#507: v1.17.1 and v1.18.0 both
# failed here with `version 'X' was not found (status: 404)`). Two defences:
#
# 1. A bounded wait until npm serves every package's workspace version
#    (scripts/wait-for-npm-versions.mjs). release.yml runs it ONCE, as its own
#    step before `mcp-publisher login`, and calls this with --skip-npm-wait, so
#    the Registry JWT (about ten minutes) is never spent polling npm. A manual
#    `--registry-only` run waits here instead.
# 2. A publish that still meets that exact 404 is retried after a growing pause
#    (MCP_REGISTRY_RETRY_DELAYS, whole seconds, per server). All servers share
#    ONE retry deadline (MCP_REGISTRY_RETRY_BUDGET_SECONDS, default 180, counted
#    from the start of this function): no pause runs past it, no retry starts
#    after it (it is checked again right before each attempt), and once it is
#    spent a 404 fails at once. A first attempt for each server always runs. 180 s of pauses plus ~1-2 s per publish call
#    (13 servers took 9 s in the v1.18.0 run) ends the step well inside the
#    token's ten minutes, with room for the login and a slow call or two.
#    Per-server delays alone did not bound this: 13 servers x 130 s of pauses
#    could outlast the token on sleeps alone.
# Any other failure is not retried.
REGISTRY_NPM_404='was not found \(status: 404\)'
MCP_REGISTRY_RETRY_DELAYS="${MCP_REGISTRY_RETRY_DELAYS:-10 20 40 60}"
MCP_REGISTRY_RETRY_BUDGET_SECONDS="${MCP_REGISTRY_RETRY_BUDGET_SECONDS:-180}"
for n in $MCP_REGISTRY_RETRY_DELAYS $MCP_REGISTRY_RETRY_BUDGET_SECONDS; do
  case "$n" in
    ''|*[!0-9]*) err "MCP_REGISTRY_RETRY_DELAYS and MCP_REGISTRY_RETRY_BUDGET_SECONDS take whole seconds, got '$n'" ;;
  esac
done

publish_to_registry() {
  local failures=()
  local server mcp_out mcp_exit f delay remaining retry_deadline
  if [ "$SKIP_NPM_WAIT" = true ]; then
    log "Skipping the npm wait (--skip-npm-wait): the caller already waited."
  elif [ "$DRY_RUN" = true ]; then
    echo "  (dry-run) node scripts/wait-for-npm-versions.mjs --fleet"
  else
    node "$REPO_ROOT/scripts/wait-for-npm-versions.mjs" --fleet \
      || err "npm does not serve every version yet; the MCP Registry would reject them. Re-run this step later."
  fi
  # Shared by every server's retries; SECONDS is bash's whole-second clock.
  retry_deadline=$((SECONDS + MCP_REGISTRY_RETRY_BUDGET_SECONDS))
  log "Publishing to MCP Registry..."
  for server in "${SERVERS[@]}"; do
    log "  Publishing $server to MCP Registry..."
    if [ "$DRY_RUN" = true ]; then
      echo "  (dry-run) cd packages/$server && mcp-publisher publish"
    else
      # shellcheck disable=SC2086 # the delays are a space-separated list of numbers
      set -- $MCP_REGISTRY_RETRY_DELAYS
      for (( ; ; )); do
        set +e
        mcp_out=$(cd "packages/$server" && mcp-publisher publish 2>&1)
        mcp_exit=$?
        set -e
        echo "$mcp_out"
        if [ "$mcp_exit" -eq 0 ] || [ "$#" -eq 0 ] || ! grep -qE "$REGISTRY_NPM_404" <<<"$mcp_out"; then
          break
        fi
        remaining=$((retry_deadline - SECONDS))
        if [ "$remaining" -le 0 ]; then
          log "  Registry retry budget (${MCP_REGISTRY_RETRY_BUDGET_SECONDS}s, shared by all servers) is spent; not retrying @cesteral/$server."
          break
        fi
        delay="$1"
        shift
        if [ "$delay" -gt "$remaining" ]; then delay="$remaining"; fi
        log "  npm has not caught up for @cesteral/$server yet; retrying in ${delay}s (${remaining}s of the shared retry budget left)..."
        sleep "$delay"
        # Again right before the next attempt: the pause (or the slow attempt
        # before it) may have used up the budget. No attempt starts after the
        # deadline. One already running is not cut short: killing a publish
        # midway would leave its state on the Registry unknown, and a single
        # call takes seconds against the minutes the token has left after the
        # 180 s budget.
        if [ $((retry_deadline - SECONDS)) -le 0 ]; then
          log "  Registry retry budget (${MCP_REGISTRY_RETRY_BUDGET_SECONDS}s, shared by all servers) is spent; not retrying @cesteral/$server."
          break
        fi
      done
      if [ "$mcp_exit" -eq 0 ]; then
        : # published cleanly
      elif grep -qF 'cannot publish duplicate version' <<<"$mcp_out"; then
        log "  Note: @cesteral/$server already published at this version — continuing."
      else
        echo "  FAIL @cesteral/$server: mcp-publisher exited $mcp_exit" >&2
        failures+=("@cesteral/$server")
      fi
    fi
  done

  if [ "${#failures[@]}" -gt 0 ]; then
    echo "" >&2
    echo "MCP Registry publish failed for ${#failures[@]} package(s):" >&2
    for f in "${failures[@]}"; do echo "  - $f" >&2; done
    err "Run mcp-publisher publish manually in the affected package(s) to inspect the error."
  fi
}

# `--registry-only`: nothing to build or pack, and no npm credentials involved.
if [ "$REGISTRY_ONLY" = true ]; then
  publish_to_registry
  log "Done! MCP Registry entries published."
  exit 0
fi

# --- Build ---
log "Building all packages..."
if [ "$DRY_RUN" = true ]; then
  echo "  (dry-run) pnpm run build"
else
  pnpm run build
fi

# --- Generate attestation manifests ---
# Writes dist/cesteral-manifest.json into each governed package so it ships
# inside the tarball. Runs after build, before pack-and-inspect.
log "Generating attestation manifests..."
if [ "$DRY_RUN" = true ]; then
  echo "  (dry-run) pnpm run generate:manifests"
else
  pnpm run generate:manifests
fi

# --- Pack-and-inspect preflight ---
# Catches the two things that have bitten first publishes in practice:
#  1. workspace:* deps surviving into the published tarball (`pnpm pack`
#     rewrites them, but if anyone swaps the packer tool or forgets a flag,
#     this gate fails loudly).
#  2. LICENSE.md missing from the tarball even though `files` claims it ships.
# Delegates per-tarball validation to scripts/inspect-tarball.mjs which exits
# non-zero on failure; we check exit status explicitly so a broken inspector
# can never silently pass.
log "Inspecting tarball contents (pack + verify)..."
PACK_TMP="$(mktemp -d)"
trap 'rm -rf "$PACK_TMP"' EXIT
PACK_OK=true

inspect_package() {
  local pkg_dir="$1"

  # pnpm pack writes a single .tgz into the destination directory. We capture
  # its path from the last line of pnpm's stdout (pnpm prints the absolute
  # path of the tarball it just produced).
  local tarball
  set +e
  tarball="$(cd "$pkg_dir" && pnpm pack --pack-destination "$PACK_TMP" 2>/dev/null | tail -n1)"
  set -e
  if [ ! -f "$tarball" ]; then
    echo "  FAIL $pkg_dir: pack produced no tarball" >&2
    PACK_OK=false
    return
  fi

  # Governed packages emit dist/cesteral-manifest.json during the
  # generate:manifests step above; require it to actually ship in the tarball —
  # a dropped manifest fails open downstream (governance silently leaves the
  # tools at 'observed' trust), so guard it here the same way we guard
  # LICENSE.md. The expectation is driven by the statically-declared `governed`
  # flag in registry.json (not on-disk file existence): if the file is missing
  # for a declared-governed package we want the inspect step to FAIL, not
  # silently skip the check. (generate:manifests already hard-fails on this same
  # mismatch; this is the belt-and-braces second line.)
  local pkg_name
  pkg_name="$(basename "$pkg_dir")"
  local expect_manifest=""
  if node "$REPO_ROOT/scripts/is-governed-package.mjs" "$pkg_name"; then
    expect_manifest="--expect-manifest"
  fi

  if ! node "$REPO_ROOT/scripts/inspect-tarball.mjs" "$tarball" $expect_manifest; then
    PACK_OK=false
  fi
}

inspect_package "packages/shared"
inspect_package "packages/contract-hash"
inspect_package "packages/contract-schema"
for server in "${SERVERS[@]}"; do
  inspect_package "packages/$server"
done

if [ "$PACK_OK" = false ]; then
  err "Tarball inspection failed. Refusing to publish — fix the issues above and re-run."
fi
log "  OK — all tarballs have resolved deps and LICENSE.md."

# --- npm publish helper ---
# Publishes each package straight from its directory with `pnpm publish`,
# which packs on the fly (rewriting workspace:* deps into the uploaded
# tarball, same as `pnpm pack`) and forwards --provenance to the underlying
# `npm publish` so CI can attach the build attestation. The previously
# pinned pnpm 8.15 had no provenance support, which forced a two-step
# `pnpm pack` + `npm publish <tarball>` workaround; pnpm 10 (now pinned)
# supports the flag natively.
# --no-git-checks: release.yml publishes from a tag checkout (detached
# HEAD), which would otherwise fail pnpm's publish-branch check.
#
# Wraps the publish so we can distinguish a tolerable "version already
# published" 403 from every other failure mode (auth, OTP, network, cache
# permission, schema validation, etc.). Previous versions of this script
# downgraded ANY non-zero exit to a warning, which meant a totally failed
# publish could still print "Done!" and exit 0. Now: anything that isn't a
# positively-identified "already published" error gets recorded as a hard
# failure and aborts the run after the loop completes.
#
# pnpm delegates the upload to `npm publish`, so the republish error body is
# still npm's:
#   "You cannot publish over the previously published versions: X.Y.Z."
# Older npm versions returned the code EPUBLISHCONFLICT for the same case.
# Matching either string is the safe positive-identification.
NPM_PUBLISH_FAILURES=()
NPM_NEWLY_PUBLISHED=0

publish_to_npm() {
  local pkg_dir="$1"
  local pkg_label="$2"

  local prov_flag=""
  if [ "$PROVENANCE" = true ]; then prov_flag="--provenance"; fi

  if [ "$DRY_RUN" = true ]; then
    echo "  (dry-run) cd $pkg_dir && pnpm publish --access public --no-git-checks $prov_flag"
    return 0
  fi

  local out exit_code
  set +e
  out=$(cd "$pkg_dir" && pnpm publish --access public --no-git-checks $prov_flag 2>&1)
  exit_code=$?
  set -e

  echo "$out"

  if [ "$exit_code" -eq 0 ]; then
    NPM_NEWLY_PUBLISHED=$((NPM_NEWLY_PUBLISHED + 1))
    return 0
  fi

  # Here-string (not a pipe) so a fast grep cannot SIGPIPE the upstream echo.
  if grep -qE 'cannot publish over the previously published|EPUBLISHCONFLICT' <<<"$out"; then
    # Tolerable on every lane, but for different reasons.
    #
    # FLEET release: most servers are unchanged and have nothing to publish, so
    # a re-run must stay idempotent.
    #
    # CONTRACTS-ONLY release: the two libraries version independently, so a tag
    # that fixes one routinely finds the other already on npm (contract-v2.3.0
    # and contract-v2.3.1 both went red this way while the changed library had
    # in fact published). That is not a failure by itself.
    #
    # What must stay a failure (issue #171) is a `contract-v*` tag that
    # publishes NOTHING: the source changed without a version bump and the
    # release is a no-op that LOOKS successful (contract-hash's __proto__ fix
    # #165 and contract-schema's annotation tightening #171 both appeared to
    # ship while the published bytes never moved). That case is caught after
    # the loop by the NPM_NEWLY_PUBLISHED check below, and an already-published
    # version whose bytes differ from the workspace is caught before publish by
    # the two *-published-parity guards.
    log "  Note: $pkg_label already published at this version — continuing."
    return 0
  fi

  echo "  FAIL $pkg_label: pnpm publish exited $exit_code (not an 'already published' error)" >&2
  NPM_PUBLISH_FAILURES+=("$pkg_label")
  return 0  # don't abort the loop; failures are reported after the loop
}

# --- Publish the leaf contract libraries first ---
# `pnpm publish` rewrites workspace:* deps to the actual resolved version of
# the workspace package, so the uploaded tarball carries real version ranges
# rather than the literal "workspace:*" string that would break consumers.
#
# @cesteral/shared declares runtime deps on BOTH @cesteral/contract-hash and
# @cesteral/contract-schema (each `workspace:*`). After the pack rewrite, the
# published shared tarball references `@cesteral/contract-hash@X` and
# `@cesteral/contract-schema@X` — versions that MUST already exist on npm, or
# `npm install @cesteral/shared` (and therefore every server that depends on
# shared) breaks. So both leaf libraries are published BEFORE shared, and a
# real failure of either aborts before shared is published. Both are also
# standalone libraries consumed directly by the downstream
# governance layer (contract-hash for the canonical definition hash,
# contract-schema for the canonical annotation/manifest surface).
log "Publishing @cesteral/contract-hash to npm..."
publish_to_npm "packages/contract-hash" "@cesteral/contract-hash"

log "Publishing @cesteral/contract-schema to npm..."
publish_to_npm "packages/contract-schema" "@cesteral/contract-schema"

if [ "${#NPM_PUBLISH_FAILURES[@]}" -gt 0 ]; then
  echo "" >&2
  echo "A contract library publish failed:" >&2
  for f in "${NPM_PUBLISH_FAILURES[@]}"; do echo "  - $f" >&2; done
  if [ "$CONTRACTS_ONLY" = false ]; then
    echo "Refusing to publish @cesteral/shared (and the servers that depend on it) against a missing dependency version." >&2
  fi
  err "Fix the contract-library publish failure(s) above and re-run."
fi

# A contract-v* tag exists to publish a contract library. If both were already
# on npm, nothing shipped: fail rather than report a no-op as a release (#171).
if [ "$CONTRACTS_ONLY" = true ] && [ "$DRY_RUN" = false ] && [ "$NPM_NEWLY_PUBLISHED" -eq 0 ]; then
  err "Neither contract library was newly published — both versions already exist on npm. Bump the version of the library you changed before tagging."
fi

# --- Contracts-only lane stops here ---
# The two contract libraries are standalone libraries consumed directly by the
# governance layer; neither is an MCP server, so there is
# nothing to publish to the MCP Registry and no reason to re-ship shared or the
# 13 servers. Stopping here is what lets a security fix in the canonicalizer
# reach governance without waiting for a fleet release (issues #165, #171, #94).
if [ "$CONTRACTS_ONLY" = true ]; then
  log ""
  log "✅ Contract libraries published (contracts-only lane)."
  log ""
  log "NEXT: bump the exact pin in the downstream governance layer"
  log "      in lockstep, refresh its lockfile, and re-run its cross-repo hash test."
  log "      Until that lands, the two repos still compute against different bytes."
  exit 0
fi

# --- Publish @cesteral/shared ---
# Abort immediately if shared fails: server tarballs have @cesteral/shared
# rewritten to the resolved version, so publishing them when shared did not
# land would leave the registry in a broken state (servers referencing a
# version of shared that doesn't exist).
log "Publishing @cesteral/shared to npm..."
publish_to_npm "packages/shared" "@cesteral/shared"

if [ "${#NPM_PUBLISH_FAILURES[@]}" -gt 0 ]; then
  echo "" >&2
  echo "@cesteral/shared publish failed; refusing to publish servers that depend on it." >&2
  err "Fix the shared publish failure above and re-run."
fi

# --- Publish each server to npm ---
for server in "${SERVERS[@]}"; do
  log "Publishing @cesteral/$server to npm..."
  publish_to_npm "packages/$server" "@cesteral/$server"
done

if [ "${#NPM_PUBLISH_FAILURES[@]}" -gt 0 ]; then
  echo "" >&2
  echo "npm publish failed for ${#NPM_PUBLISH_FAILURES[@]} package(s):" >&2
  for f in "${NPM_PUBLISH_FAILURES[@]}"; do echo "  - $f" >&2; done
  err "Aborting before MCP Registry step. Re-run after fixing the failures above."
fi

if [ "$NPM_ONLY" = true ]; then
  log "Skipping MCP Registry publishing (--npm-only)"
else
  publish_to_registry
fi

log "Done! All packages published."
