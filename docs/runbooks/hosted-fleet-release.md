# Runbook: roll the hosted connector fleet to a release

Use this to move the Cloud Run fleet to a tagged release. It prepares the rollout and
changes nothing by itself. Every command is run by the person who owns the deploy,
under their own credentials. Nothing here authorises a deploy, a secret change, a
release publication or a live advertising write.

**Decision recorded (owner, 23 Dec 2026): the app calls the Cloud Run services
directly. The fleet load balancer stays off.** The services keep their `run.app` URLs
through a rollout. See [Verify: Cloud Run direct](#5-verify-cloud-run-direct).

## 1. Choose the release, and separate the code from the tooling

Two things are chosen separately:

- **Build source:** the commit whose code is shipped (`--source-ref`). A release tag,
  because a tag is what npm published and what the release manifests describe. Each
  governed tool's `definitionHash` in those manifests is the value a downstream
  consumer compares against.
- **Tooling:** `scripts/deploy.sh` and `terraform/`, from the checkout you run them in.

They need not be the same commit. `v1.23.0` predates the preflight, digest pinning and
`--source-ref`, so the tooling must come from a newer checkout (this repository's `main`
once the change is merged). Do **not** `git switch` to the tag to deploy: that brings
back the old script, whose `--skip-build` pinned `:latest`.

```bash
git switch main && git pull --ff-only          # the tooling
git fetch origin tag v1.23.0                   # the code to ship
```

Which release to ship is an open owner decision. Hash movement from `v1.23.0` to `main`
is 19 tool hashes, 12 of them governed write tools in four connectors:

|                              | `v1.23.0`                                                                    | next release (`v1.23.1` or later)                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Matches the app's pinned set | Yes: all 163 admitted hashes equal the tag's                                 | No, until the app pins and re-bakes the new versions                                                             |
| Includes later fixes         | No (id forms, payload targets, msads reads, per-row values, report clean-up) | Yes                                                                                                              |
| Needs                        | Nothing published                                                            | Version bumps (none made yet), a release tag, npm publish, then the app's pin bump and `generate:blessed-hashes` |
| Order if the app is behind   | n/a                                                                          | App first, connectors second. The other way round makes the 12 changed write tools read as `drifted` in the app  |

## 2. Preflight (changes nothing)

Set the project for this shell only, then:

```bash
export GCP_PROJECT_DEV="<project id>"
./scripts/deploy.sh dev --plan-only --source-ref v1.23.0
```

`--plan-only` is a preflight. It does not build or push an image, does not touch
docker's config, does not change `gcloud`'s active project (the project is passed to
this process only), does not import or modify Terraform state, takes no state lock
(`-lock=false`), applies nothing, deploys no revision and modifies no secret. Tests in
`scripts/lib/deploy-image-pin.test.mjs` pin each of those. Its only writes are the local
deploy record and Terraform's local `.terraform` directory.

What it needs and does:

- The images must already exist under the source commit's 7-character SHA tag (or
  `--image-tag`). It stops before Terraform, naming the services, if one is missing. On
  a first deploy nothing exists yet, so run a plain `terraform plan` by hand.
- It resolves every tag to a digest and pins the plan to the digests.
- It reads what each service runs now, and writes both to
  `deploy-records/dev-<tag>-preflight-<time>.json` (gitignored). Keep that file.

Read the plan. Expect each service's image to change. Anything else needs an
explanation before an apply. The Terraform in the tooling checkout is newer than the
tag's: it carries a Firestore quota store for TikTok (off unless
`enable_tiktok_app_quota_store`) and the decision-token posture defaults (`enforce` plus
a Firestore jti store). **`dev.tfvars` must pin `governance_token_mode`,
`enable_governance_jti_store` and `enable_fleet_lb = false` to match the applied state,
or the plan creates the load balancer and a jti store (78 creates in the dev drift
check before it was pinned).** A plan that creates the load balancer contradicts the
decision above. Stop and fix the tfvars.

## 3. Build, push, deploy

Only when the owner has authorised the deploy. From the tooling checkout, with a clean
tree:

```bash
./scripts/deploy.sh dev --source-ref v1.23.0
```

It checks `v1.23.0` out into a throwaway git worktree, builds `linux/amd64` there, tags
each image with that commit's SHA only (never `latest`), pushes, resolves the digest of
what was pushed, pins Terraform to digests, applies, health-checks every service and
rolls a failing service back to its previous revision. The worktree is removed on exit.
A production build from the checkout (no `--source-ref`) refuses a dirty tree.

To redeploy images that are already pushed (a retry after a failed apply), name them:

```bash
./scripts/deploy.sh dev --skip-build --image-tag <sha>
```

Both refuse `latest` and `<env>-latest`. Why: Cloud Build pushes `:<sha>` and
`:<env>-latest`, never `:latest`. `--skip-build` used to pin `:latest`, which only an
earlier full `deploy.sh` build had pushed, so a skip-build deploy re-deployed whatever
that build left there, and the fleet stayed on a 24 Nov image.

## 4. Records and rollback

Every run writes `deploy-records/<env>-<tag>-<mode>-<time>.json`:

- `images`: the digest each service was pinned to.
- `previous`: the image each service ran before, and its digest where it could be
  resolved. A service whose previous image has no resolvable digest cannot be rolled
  back by the script.
- `status`: `planned`, `applied`, or `applied-health-check-failed`.

Run the preflight before the deploy and keep its record: its `previous` block is the
rollback target. Keep the deploy's record too.

Roll back every service to the images in a record:

```bash
./scripts/deploy.sh dev --plan-only --rollback-from deploy-records/<preflight record>.json
./scripts/deploy.sh dev --rollback-from deploy-records/<preflight record>.json
```

It stops if the record names no previous digest for a service, or if an image is no
longer in the registry. To move one service's traffic only:

```bash
gcloud run services update-traffic <service> --region europe-west2 \
  --to-revisions=<previous-revision>=100
```

Terraform reports that as drift on the next plan; redeploy afterwards so state and
reality agree. The registry deletes untagged images after a week and keeps tagged ones.

## 5. Verify: Cloud Run direct

These are read-only. They prove the path the app uses after the switch: IAM-locked
`run.app` URLs, called with a Google ID token whose audience is that URL.

| Check                      | How                                                                                                                     | Pass when                                                                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image is what was recorded | `gcloud run services describe <svc> --region europe-west2 --format='value(spec.template.spec.containers[0].image)'`     | equals `images.<svc>.digestRef` in the deploy record                                                                                                                   |
| IAM authentication         | anonymous `curl -s -o /dev/null -w '%{http_code}' $URL/health`                                                          | `403` (the lock holds; `200` means `allow_unauthenticated` is on)                                                                                                      |
| Authenticated health       | the same with `-H "Authorization: Bearer $(gcloud auth print-identity-token)"` (your account needs `roles/run.invoker`) | `200`                                                                                                                                                                  |
| Invoker list               | `gcloud run services get-iam-policy <svc> --region europe-west2`                                                        | only the app's invoker service account (and the people who deploy) hold `roles/run.invoker`; no `allUsers`                                                             |
| Audience                   | the app mints the ID token with `aud` = the origin it calls; a direct `run.app` URL is its own audience                 | `custom_audiences` is empty while the load balancer is off (`enable_fleet_lb = false`), so no custom audience is needed                                                |
| Allowed origins            | the app's `FLEET_INVOKER_ALLOWED_ORIGINS` lists every `run.app` origin it calls                                         | each URL from `gcloud run services describe <svc> --format='value(status.url)'` is listed; an unlisted origin gets no token and Cloud Run answers `403`                |
| Deployment identity        | read `GET $URL/.well-known/mcp/server-card.json` with the ID token and look for a `deployment` block                    | see below                                                                                                                                                              |
| Environment separation     | the project in each URL's service, against the project the app's Production override should call                        | every URL the override names belongs to the intended project. The fleet runs in the project named by `GCP_PROJECT_DEV`; confirm that is the one Production should call |
| Governed read              | through the app on the deployed build: a manual tools refresh, then one governed read (a campaign or account list)      | returns data. Writes stay blocked                                                                                                                                      |

**Deployment identity.** A connector serves a `deployment` block (a Google-signed
identity token, its service account, revision and image digest) only when
`DEPLOYMENT_IDENTITY_AUDIENCE` is set on the service. **This repository's Terraform does
not set it** (checked: no variable or environment entry names it). So today the card has
no `deployment` block, and the app can bind a connector's identity only if its binding
mode is `off`. If the app arms `shadow` or `enforce`, each service needs that variable
set to its own `run.app` origin, character for character: a Terraform change that is not
made here and needs the owner's decision.

## Refresh the drift-check secret

The scheduled check (`.github/workflows/terraform-drift.yml`) plans with the tfvars
stored in the `TF_VARS_<ENV>` secret. It refuses to run, and reports "could not check",
when that secret does not pin settings whose defaults differ from what was applied
(`governance_token_mode`, `enable_governance_jti_store`, `request_state_secret_name`,
`enable_drift_check_reader`). The message names every missing variable.

The fix is to refresh the secret from the tfvars file that was last applied, not to edit
the workflow. This changes a repository secret, so it is the owner's step:

```bash
# on the machine whose terraform/dev.tfvars is the one used for apply
grep -E '^(governance_token_mode|enable_governance_jti_store|request_state_secret_name|enable_drift_check_reader)[[:space:]]*=' terraform/dev.tfvars
gh secret set TF_VARS_DEV --repo cesteral/mcp-open-advertising < terraform/dev.tfvars
gh workflow run terraform-drift.yml --repo cesteral/mcp-open-advertising
```

The first command must print all four; if one is missing, add it with the value that is
applied (see `terraform output` and the live service environment) rather than the
default. The secret is a whole file, so refresh it again after any later tfvars change.

After a rollout the daily check will show each service's image as an update. That is
tolerated and is not an alert.
