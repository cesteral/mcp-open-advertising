# On-demand production connectors: assessment

Production provisions only the connectors a deployment needs; development keeps the whole fleet.
Nothing here provisions, applies, deploys or changes cloud configuration; it describes code and how to check it.

What changed in the repository:

| Ruling                            | Change                                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit connector selection      | `connector_selection` (terraform/variables.tf). `null` = every stable server (development, addresses unchanged). Production must set a list; `[]` provisions none.                                                              |
| Unselected means unavailable      | No Cloud Run service exists, so nothing executes through it.                                                                                                                                                                    |
| No unintended destroy             | `prevent_destroy` on the Cloud Run service, an unknown name is refused (not dropped), overrides (resources, token mode, auth mode) for unselected names are refused. Proven locally: [Proof](#proof-that-nothing-is-destroyed). |
| Scale-to-zero defaults            | `prod.tfvars.example`: min 0, 1 vCPU, 512Mi, request-based CPU, startup CPU boost; per-connector `service_resource_overrides` now also carries `cpu_always_allocated`. Max instances stays 1 (`fleet_max_instances_cap`).       |
| Load balancer, VPC connector, NAT | Load balancer: unchanged, off. The production example no longer creates a VPC (`create_vpc = false`); NAT and the VPC connector stay off. No new fixed resource.                                                                |

## Proof that nothing is destroyed

No cloud access is needed, because the google provider is mocked (`terraform test`, Terraform >= 1.7).

1. **Dev addresses do not move.** The same apply was run against `main` and against this branch with
   the development inputs and `connector_selection` unset. The 288 resource addresses on `main` are
   all present and unchanged; the branch adds exactly one, `terraform_data.connector_selection_valid`,
   which has no cloud effect. `terraform/tests/connector_selection.tftest.hcl` keeps the 13 `for_each` keys pinned.
2. **Removing a deployed connector is refused.** `scripts/check/terraform-selection-removal.sh` applies the
   whole fleet to the mock, then plans with `meta-mcp` dropped, and requires "Instance cannot be destroyed".
   It has a negative control (the same plan with nothing dropped must pass) and a variant with every other
   guard removed, so the Cloud Run service's own guard is shown to refuse the removal by itself.
3. **Mistakes fail loudly.** A production plan with `connector_selection = null`, a typo (`metta-mcp`), a
   duplicate, or an override for an unselected connector is refused by a precondition. A typo is never
   quietly dropped, because dropping it would plan a destroy.

What the mock cannot show: the live API's view of an in-place update. The first plan against the real dev
project should be read for one extra `terraform_data` and no change to any service
(`./scripts/deploy.sh dev --plan-only`), because `startup_cpu_boost` is new on the service
(default `false`, which is the provider default).

**Retiring a connector** is a deliberate act with its own procedure and the owner's approval: see [terraform/README.md, "Retiring a connector"](../../terraform/README.md#retiring-a-connector). A connector whose first revision fails to start is the other case that meets the guard (a tainted service); the same section says how to recover.

## Scale to zero: what each concern needs

**Cold start.** Measured locally (a local development machine, `node dist/index.js`, no OTel exporters, no network): 0.5-0.75 s from process
start to a healthy `/health` for twelve connectors, 1.2 s for `dbm-mcp` (the `googleapis` bundles). On Cloud Run add image pull,
sandbox start, Firestore client construction under `enforce`, OTel exporter setup and, on the first request, the upstream
`validate()` call. The process itself starts in about a second locally, but the service's startup probe (`initial_delay_seconds = 10`, `period_seconds = 10` in `terraform/modules/mcp-service/main.tf`) probably holds the first request for at least 10 s whatever the boot time, and `startup_cpu_boost` does not shorten that. Treat roughly 10-20 s as the planning figure; this is an **estimate, not a measurement**, and shortening the probe delay is a separate change. Measure it on dev with
the commands in [Checks you run](#checks-you-run). A caller's timeout must exceed a cold start; a person watching sees it.

**Session recovery.** Two eras share one endpoint ([stateless-serving.md](stateless-serving.md)).

- A 2026-07-28 client is stateless: services are keyed by credential fingerprint and rebuilt on demand. Scale to zero costs only latency.
- A 2025-era client holds a session in memory on one instance. After scale-in the connector answers 404 "session not found";
  a client that re-initialises and re-sends once is safe even for a governed write, because the session lookup precedes tool dispatch, so the tool never ran. A client that does not
  re-initialise stays broken until it reconnects. **Any third-party client of a production connector needs that behaviour**; say so in onboarding.
- Report CSV handles (`report-csv://`) live in memory; with `REPORT_SPILL_BUCKET` unset a handle does not survive scale-in. Leave spill off only if a lost handle is acceptable, otherwise enable the 1-day spill bucket (its objects expire after a day).

**Replay protection.** The Firestore jti store is the only cross-instance state and survives scale to zero. The posture does not depend on instance count: `enforce` still refuses to boot without it. At startup the connector only constructs the Firestore client and checks that the store is the distributed one; it makes no network call, so an unreachable Firestore does not stop the service booting or fail `/health`. The first governed write then fails, and that is the symptom to look for.

**Concurrent customers.** `max_instances = 1` stays: one instance per connector serves every customer at concurrency 80. Node is single-threaded,
the connectors are I/O-bound (upstream API waits) and idle RSS is 125-200 MB, so one vCPU/512Mi suits an early deployment.
**CPU and memory under real concurrency are unmeasured**; load-test one connector on dev before sizing.
Account isolation does not change: sessions and upstream clients are keyed by credential, and per-instance state is a cache.

**Background and scheduled work.** The connectors have none that must run between requests: only unref'd timers (rate-limiter cleanup, session sweep,
a 5 s interaction-log flush in `gcs` mode, a 60 s OTel metric export). Under request-based CPU these are throttled between requests, so the last
interval of metrics and (in `gcs` log mode) buffered interaction records can be delayed to the next request or to the SIGTERM shutdown, which flushes both
(`server-bootstrap.ts`, 7 s drain inside Cloud Run's 10 s). A crash or OOM loses them either way.
The in-process rate limiter resets at each cold start; upstream quota protection that must survive restarts is the TikTok Firestore quota store (`enable_tiktok_app_quota_store`).

**Do probes or scheduled requests prevent scale to zero?** Container probes (startup 10 s, liveness 30 s) are run by the platform on a running
instance and are not requests; the design assumes they do not hold an instance open. The uptime checks request `/health` anonymously and, with
`allow_unauthenticated = false`, are answered 403 by IAM before the container (the page for Cloud Run billing says IAM-denied requests are not billed). **That an
IAM-denied request starts no instance is expected but not documented where I could read it**. If anyone sets `allow_unauthenticated = true`, a 200 check every 15 minutes
from six regions would keep every connector awake and the monitoring module would then expect 200: the production example pins false. `deploy.sh`'s health gate and any smoke test do wake services; that is intended.
Verify with the instance-count check below.

**Can connectors become stateless?** For modern-era clients they already are. Remaining state: (1) 2025-era sessions, (2) report-CSV handles, (3) the rate limiter, (4) upstream OAuth tokens cached in memory
(re-fetched after a cold start, one extra upstream call). Lifting `max_instances = 1` needs (1) and (2) solved or every client on the modern era and spill on; that is #243's exit condition and is not changed here.

**Warm instances.** Warm a connector (`min_instances = 1` in `service_resource_overrides`) only where measured first-call latency justifies it, and say why in the tfvars comment. `startup_cpu_boost` is cheap but only speeds the process start, not the startup probe wait, so it is not a substitute. A warm connector with CPU always allocated is billed for every second of the month, which is why that is no longer the default.

**Defaults I would not force.** Request-based CPU is safe for every connector _as written_. Two things argue for a per-connector override rather than a fleet default:
`dbm-mcp` (idle 200 MB, large report downloads: give it `memory_limit = "1Gi"` if its measured peak needs it) and any connector a customer drives with
streaming or long upstream waits (CPU is billed per active request second, not per instance, so long calls cost more but still work). No default here is unsafe for execution: writes use their own time budget and are not retried.

## Checks you run

All read-only. Replace `$DEV` and `$PROD` with the project ids.

```bash
# What exists and what it costs to leave there
gcloud run services list --project $DEV --region europe-west2 --format='table(metadata.name,spec.template.metadata.annotations["autoscaling.knative.dev/minScale"],spec.template.spec.containers[0].resources.limits)'
gcloud run services list --project $PROD --region europe-west2          # expected: none yet
gcloud services list --enabled --project $PROD --format='value(config.name)'
gcloud compute addresses list --project $DEV                              # reserved / unused addresses
gcloud compute forwarding-rules list --project $DEV                       # load balancer rules
gcloud compute routers list --project $DEV                                # NAT
gcloud compute networks vpc-access connectors list --region europe-west2 --project $DEV
gcloud artifacts docker images list europe-west2-docker.pkg.dev/$DEV/cesteral --include-tags --format='value(package,tags)' | wc -l
gcloud secrets list --project $DEV --format='value(name)' | wc -l
gcloud firestore databases list --project $DEV
gcloud billing budgets list --billing-account <id>

# Does anything keep a connector awake? Instance count for one connector over 24 h: Metrics Explorer,
# metric run.googleapis.com/container/instance_count, filter service_name = meta-mcp; or the REST API
# (GNU date shown; on macOS use `date -u -v-24H +%FT%TZ`):
curl -s -H "Authorization: Bearer $(gcloud auth print-access-token)" -G "https://monitoring.googleapis.com/v3/projects/$DEV/timeSeries" \
  --data-urlencode 'filter=metric.type="run.googleapis.com/container/instance_count" AND resource.labels.service_name="meta-mcp"' \
  --data-urlencode "interval.startTime=$(date -u -d '-24 hours' +%FT%TZ)" --data-urlencode "interval.endTime=$(date -u +%FT%TZ)"

# Cold start: time the first authenticated call after 20 idle minutes
curl -s -o /dev/null -w '%{time_total}s\n' -H "Authorization: Bearer $(gcloud auth print-identity-token)" https://<service-url>/health
```
