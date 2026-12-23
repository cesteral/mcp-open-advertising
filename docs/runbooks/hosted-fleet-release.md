# Runbook: roll the hosted connector fleet to a release

Use this to move the Cloud Run fleet to a tagged release. It prepares the rollout and
changes nothing by itself. Every command is run by the person who owns the deploy,
under their own credentials. Nothing here authorises a deploy, a secret change, a
release publication or a live advertising write.

**Decision recorded (owner, 23 Dec 2026): the app calls the Cloud Run services
directly. The fleet load balancer stays off.** The services keep their `run.app` URLs
through a rollout. See [Verify: Cloud Run direct](#5-verify-cloud-run-direct).

> **Which connectors (owner ruling, 23 Dec 2026).** An environment runs the connectors in its tfvars'
> `connector_selection`; development leaves it unset (every stable server). Production lists only what a deployment needs.
> `deploy.sh` builds, pins and health-checks the selected set, and a connector that is not selected has no service.
> Cloud Build still builds every stable image, and a rollback (`--rollback-from`) refuses while any selected connector
> has no previous digest, which is the case right after a connector is first activated: roll that connector back by hand. See [on-demand-production.md](../architecture/on-demand-production.md).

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

Which release to ship is an open owner decision. Hash movement from `v1.23.0` to
connectors `main` (`b94e54ef`) is 19 tool hashes, 12 of them governed write tools in four
connectors. Three options:

|                               | A. `v1.23.0` (the tag)                                                                                                                                                                                                                                            | B. `main`'s commit, unpublished                             | C. a new `v1.23.1`                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Matches the app's pinned set  | Yes: all 163 admitted hashes equal the tag's                                                                                                                                                                                                                      | No: 12 write tools read as `drifted` until the app re-bakes | No, until the app pins and re-bakes the new versions                                                        |
| Provenance-signed npm release | Yes                                                                                                                                                                                                                                                               | **No**: images from a commit no release covers              | Yes, once published                                                                                         |
| Fixes left out                | #587 (`msads_get_entity` could read an id from `additionalParams` and answer with a snapshot labelled for another entity) and #589 (the id-form check on **every** read tool: ids reach URL paths from model-supplied arguments), plus #588 and #590 (write-only) | None                                                        | None                                                                                                        |
| Needs                         | Nothing published                                                                                                                                                                                                                                                 | Nothing published                                           | Version bumps (none made yet), a tag, an npm publish, then the app's pin bump and `generate:blessed-hashes` |
| Order if the app is behind    | n/a                                                                                                                                                                                                                                                               | App first                                                   | App first, connectors second                                                                                |

Option A accepts #587 and #589 as open risk on the read path. "Writes are blocked" does
not cover them, because both affect reads. Options B and C close them.

## 2. Check the images, build them if absent, then preflight

Three steps, with three different authorities. The first two are read-only; building is
a registry write and needs its own go-ahead from the owner.

**2a. Do the images exist? (read-only).** Cloud Build pushes `:<sha>` per service, but
nobody has confirmed it did for the chosen commit:

```bash
SHA=$(git rev-parse --short=7 v1.23.0)
REGISTRY=europe-west2-docker.pkg.dev/$GCP_PROJECT_DEV/cesteral
for s in $(node scripts/fleet.mjs deployable); do
  printf '%s ' "$s"; gcloud artifacts docker images describe "$REGISTRY/$s:$SHA" \
    --project "$GCP_PROJECT_DEV" --format='value(image_summary.digest)' || echo MISSING
done
```

**2b. If any are missing, build them (a registry write: owner's separate go-ahead).**
This does not plan or deploy:

```bash
./scripts/deploy.sh dev --build-only --source-ref v1.23.0
```

It builds the tag in a temporary worktree, pushes `:<sha>` only (never `latest`),
records the digests in `deploy-records/` and stops before Terraform.

**2c. Preflight (changes nothing).**

```bash
export GCP_PROJECT_DEV="<project id>"
./scripts/deploy.sh dev --plan-only --source-ref v1.23.0
```

`--plan-only` does not build or push an image, does not touch docker's config, does not
change `gcloud`'s active project (the project is passed to this process only), does not
import or modify Terraform state, takes no state lock (`-lock=false`), applies nothing,
deploys no revision and modifies no secret. `scripts/lib/deploy-image-pin.test.mjs`
holds this as an allow-list: a preflight may make only the read-only `gcloud`
(`artifacts docker images describe`, `artifacts repositories describe`,
`run services describe`, `run revisions describe`), `terraform` (`init`, `state list`,
`plan -lock=false`) and `git rev-parse` calls, and no `docker` or `curl` call. Its only
writes are the local deploy record and Terraform's local `.terraform` directory.

- It stops before Terraform, naming the services, if an image is missing.
- It resolves every tag to a digest and pins the plan to the digests.
- It reads what each service runs now, from the serving revision, and writes both to
  `deploy-records/dev-<tag>-preflight-<time>.json` (gitignored).

Read the plan. Expect each service's image to change. Anything else needs an explanation
before an apply. The Terraform in the tooling checkout is newer than the tag's: it
carries a Firestore quota store for TikTok (off unless `enable_tiktok_app_quota_store`)
and the decision-token posture defaults (`enforce` plus a Firestore jti store).
**`dev.tfvars` must pin `governance_token_mode = "enforce"`,
`enable_governance_jti_store = true` and `enable_fleet_lb = false`.** A plan that
creates the load balancer contradicts the Cloud Run decision above. Stop and fix the
tfvars.

**Decision tokens: enforce with the jti store (owner ruling, 23 Dec 2026).** An
operational hosted deployment runs `enforce` with the Firestore jti store. That
supersedes the 19 Dec pin to `warn` (#545). If the applied state is still `warn`, the
plan will show a Firestore database (its location is immutable), the runtime service
accounts' `roles/datastore.user`, `GOVERNANCE_JTI_STORE=firestore` and
`GOVERNANCE_TOKEN_MODE=enforce` on every service. Read that as the intended change,
not as drift, and do not apply it without the owner. `enforce` also needs the
decision-token secret to hold a version before the apply, or the revisions fail to
deploy. Keep every integration that depends on the fleet unavailable until the checks
in section 5 pass: enforcement, identity and replay protection are all verified.

## 3. Deploy

Only when the owner has authorised the deploy. From the tooling checkout, with the
images already built (step 2) so the deploy pins exactly the digests the preflight
showed:

```bash
./scripts/deploy.sh dev --skip-build --image-tag <sha>
```

Do not pass `--source-ref` without `--skip-build` here: that rebuilds, and the new
digests are not the ones that were preflighted. The script applies, health-checks every
service and rolls a failing service back to its previous revision. The record of this
run (`mode: deploy`) holds `previous`, read right before the apply, which is the
rollback target. Keep it.

Both refuse `latest` and `<env>-latest`. Why: Cloud Build pushes `:<sha>` and
`:<env>-latest`, never `:latest`. `--skip-build` used to pin `:latest`, which only an
earlier full `deploy.sh` build had pushed, so a skip-build deploy re-deployed whatever
that build left there, and the fleet stayed on a 24 Nov image.

## 4. Records and rollback

Every run writes `deploy-records/<env>-<tag>-<mode>-<time>.json`:

- `images`: the digest each service was pinned to.
- `previous`: for each service, what it serves now, built from its **traffic
  allocation**, not from the latest ready revision (the newest ready revision is not
  always the one serving). It holds `serving` (each revision taking traffic, its
  percentage and tags, its image, its **digest** and its decision-token posture,
  `GOVERNANCE_TOKEN_MODE` and `GOVERNANCE_JTI_STORE`), `latestReadyRevision`,
  `latestCreatedRevision`, `latestReadyIsServing`, and, only when exactly one revision
  serves 100% of traffic and reports a digest, `digestRef`. A revision that holds a tag at 0% takes no traffic, so it is not recorded in `serving`. The digest is read from
  the revision, never by resolving the spec's tag today: Cloud Run fixes a tag to a
  digest when a revision is created, and Cloud Build moves `<env>-latest` on every
  build. A split, no serving revision or a missing digest leaves `digestRef` empty
  with a `note`, and the script cannot roll that service back. The preflight prints
  the same as lines: the traffic split, each digest, and a warning when the latest
  ready revision is not serving. (The revision `status.imageDigest` field and the
  service `status.traffic` list are Cloud Run's; confirm they print on your `gcloud`
  version in the first preflight.)
- `status`: `planned`, `built`, `applied`, or `applied-health-check-failed`.

Roll back every service to the images in the record of the deploy being undone. A
preflight or build record is refused, because its `previous` is stale as soon as
anything deploys after it:

```bash
./scripts/deploy.sh dev --plan-only --rollback-from deploy-records/<deploy record>.json
./scripts/deploy.sh dev --rollback-from deploy-records/<deploy record>.json
```

It stops if the record names no previous digest for a service, or if an image is no
longer in the registry. To move one service's traffic only:

```bash
gcloud run services update-traffic <service> --region europe-west2 \
  --to-revisions=<previous revision from the record>=100
```

Terraform reports that as drift on the next plan; redeploy afterwards so state and
reality agree. The registry deletes untagged images after a week and keeps tagged ones.

## 5. Verify: Cloud Run direct

These are read-only. They prove the path the app uses after the switch: IAM-locked
`run.app` URLs, called with a Google ID token whose audience is that URL.

| Check                      | How                                                                                                                                                                                                                 | Pass when                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image is what was recorded | `gcloud run services describe <svc> --region europe-west2 --format='value(spec.template.spec.containers[0].image)'`                                                                                                 | equals `images.<svc>.digestRef` in the deploy record                                                                                                                                                           |
| IAM authentication         | anonymous `curl -s -o /dev/null -w '%{http_code}' $URL/health`                                                                                                                                                      | `403` (the lock holds; `200` means `allow_unauthenticated` is on)                                                                                                                                              |
| Authenticated health       | the same with `-H "Authorization: Bearer $(gcloud auth print-identity-token)"` (your account needs `roles/run.invoker`)                                                                                             | `200`                                                                                                                                                                                                          |
| Invoker list               | `gcloud run services get-iam-policy <svc> --region europe-west2`                                                                                                                                                    | only the app's invoker service account (and the people who deploy) hold `roles/run.invoker`; no `allUsers`                                                                                                     |
| Audience                   | the app mints the ID token with `aud` = the origin it calls; a direct `run.app` URL is its own audience                                                                                                             | `custom_audiences` is empty while the load balancer is off (`enable_fleet_lb = false`), so no custom audience is needed                                                                                        |
| Allowed origins            | the app's `FLEET_INVOKER_ALLOWED_ORIGINS` lists every `run.app` origin it calls                                                                                                                                     | each URL from `gcloud run services describe <svc> --format='value(status.url)'` is listed; an unlisted origin gets no token and Cloud Run answers `403`                                                        |
| Deployment identity        | read `GET $URL/.well-known/mcp/server-card.json` with the ID token and look for a `deployment` block                                                                                                                | see below                                                                                                                                                                                                      |
| Environment separation     | the project in each URL's service, against the project the app's Production override should call                                                                                                                    | every URL the override names belongs to the intended project. The fleet runs in the project named by `GCP_PROJECT_DEV`; confirm that is the one Production should call                                         |
| Decision tokens            | the preflight's serving-revision lines (`token mode enforce, jti store firestore`), or `gcloud run revisions describe <serving revision> --format=json` and read `GOVERNANCE_TOKEN_MODE` and `GOVERNANCE_JTI_STORE` | every serving revision shows `enforce` and `firestore`. Replay protection in practice (a reused decision token is refused on a second instance) needs app-side evidence and stays unverified until it is shown |
| Governed read              | through the app on the deployed build: a manual tools refresh, then one governed read (a campaign or account list)                                                                                                  | returns data. Writes stay blocked                                                                                                                                                                              |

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
