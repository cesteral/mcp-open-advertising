# Runbook: roll the hosted connector fleet to a release

Use this to move the Cloud Run fleet to a tagged release (first use: `v1.23.0`). It
prepares the rollout and changes nothing by itself. Every command is run by the person
who owns the deploy, under their own credentials.

The fleet is the stable servers in `registry.json`. `scripts/deploy.sh` builds,
pushes and applies Terraform for all of them in one run, and rolls a service back to
its previous revision when its health check fails.

## 1. Choose the commit: the release tag, not `main`

A release tag is what npm published and what the release manifests describe. Each
governed tool's `definitionHash` in those manifests is the value a downstream
consumer compares against. Images built from a later commit can carry different
hashes for the same tool names.

- `v1.23.0` is commit `3ec83c7` (19 Dec 2026).
- `main` is ahead of it, including changes to
  `scripts/lib/tool-definition-hashes.snapshot.json`. Re-check with
  `git diff v1.23.0 origin/main --stat -- scripts/lib/tool-definition-hashes.snapshot.json`.

Build from the tag. To ship what is on `main`, cut a new release first (`v1.23.1` or
later) and build from that tag instead. Do not build `main` and call it `v1.23.0`.

```bash
git fetch origin tag v1.23.0
git switch --detach v1.23.0
SHA=$(git rev-parse --short HEAD)   # 3ec83c7: the tag every image gets
```

## 2. Before touching anything

1. **Check what is running now.** Read each service's image so the rollback target is
   written down:

   ```bash
   gcloud run services list --region europe-west2 --project "$PROJECT_ID" \
     --format='table(metadata.name, spec.template.spec.containers[0].image)'
   ```

2. **Refresh the drift-check secret** if the daily check is reporting "could not
   check" (see [below](#refresh-the-drift-check-secret)). A rollout is easier to
   judge when the check is working.
3. **Run a plan first**, and read it:

   ```bash
   export GCP_PROJECT_DEV="$PROJECT_ID"
   ./scripts/deploy.sh dev --plan-only
   ```

   Expect each service's image to change and nothing else. A plan that creates or
   destroys anything else means `dev.tfvars` does not match the applied state: stop
   and find out why before applying.

4. **Terraform and the load balancer.** If the load balancer is switched off and its
   reserved address sits outside state, a full plan is correct only when
   `dev.tfvars` has `enable_fleet_lb = false`. Do not use `-target` with
   `deploy.sh`; it does not pass one.

## 3. Build, push, deploy

From the tag checkout, with a clean tree:

```bash
./scripts/deploy.sh dev          # builds linux/amd64, pushes :$SHA, plans, applies
```

On an Apple Silicon machine the amd64 build runs under emulation and is slow. The
build is serial. The script pushes the SHA tag only; it no longer pushes `latest`.

A production build refuses a tree with uncommitted changes, because the SHA tag
would not match that commit.

To redeploy images that are already pushed (a retry after a failed apply, or a
rollback to an older build), name them. `--skip-build` stops before Terraform if any
service lacks the tag, and refuses `latest` and `<env>-latest`:

```bash
./scripts/deploy.sh dev --skip-build --image-tag 3ec83c7
```

Why this matters: Cloud Build pushes `:<sha>` and `:<env>-latest`, never `:latest`.
`--skip-build` used to pin `:latest`, which only an earlier full `deploy.sh` build had
pushed. A skip-build deploy therefore re-deployed whatever that last build left
there, and the fleet stayed on a 24 Nov image.

## 4. Verify

```bash
./scripts/smoke-test.sh dev
```

Then check each service reports the release, using your own identity token (the
fleet is IAM-locked, so an anonymous request returns 403, which is expected):

```bash
TOKEN=$(gcloud auth print-identity-token)
for s in $(node scripts/fleet.mjs deployable); do
  url=$(gcloud run services describe "$s" --region europe-west2 --format='value(status.url)')
  printf '%s ' "$s"
  curl -s -H "Authorization: Bearer $TOKEN" "$url/.well-known/mcp/server-card.json" \
    | jq -c '{version}'
done
```

Also confirm the running image of each service is `:$SHA` (the command in step 2).
The governed tools' hashes can be compared with the release manifests; see
[release-attestation.md](../architecture/release-attestation.md).

A service that fails its health check is rolled back to the previous revision by
the script, and the run exits non-zero. Read which services it names before
retrying.

## 5. Roll back

Either redeploy the previous tag you wrote down in step 2:

```bash
./scripts/deploy.sh dev --skip-build --image-tag <previous-sha>
```

or move traffic back to the previous revision of one service:

```bash
gcloud run services update-traffic <service> --region europe-west2 \
  --to-revisions=<previous-revision>=100
```

Terraform will report the traffic move as drift on the next plan; redeploy the
tag afterwards so state and reality agree. The registry deletes untagged images after a week
and keeps tagged ones, so a previous release's SHA tag stays available.

## Refresh the drift-check secret

The scheduled check (`.github/workflows/terraform-drift.yml`) plans with the tfvars
stored in the `TF_VARS_<ENV>` secret. It refuses to run, and reports "could not
check", when that secret does not pin settings whose defaults differ from what was
applied (`governance_token_mode`, `enable_governance_jti_store`,
`request_state_secret_name`, `enable_drift_check_reader`). The message names every
missing variable.

The fix is to refresh the secret from the tfvars file that was last applied, not to
edit the workflow:

```bash
# on the machine whose terraform/dev.tfvars is the one used for apply
grep -E '^(governance_token_mode|enable_governance_jti_store|request_state_secret_name|enable_drift_check_reader)[[:space:]]*=' terraform/dev.tfvars
gh secret set TF_VARS_DEV --repo cesteral/mcp-open-advertising < terraform/dev.tfvars
gh workflow run terraform-drift.yml --repo cesteral/mcp-open-advertising
```

The first command must print all four; if one is missing, add it with the value that
is applied (see `terraform output` and the live service environment) rather than the
default. The secret is a whole file, so refresh it again after any later tfvars
change.

After a rollout the daily check will show each service's image as an update. That is
tolerated and is not an alert.
