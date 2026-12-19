# Runbook: recover the fleet load balancer

Use this when the fleet domain stops answering (TLS errors, 502s, DNS that does not
resolve) while the individual Cloud Run services are still healthy, or when the
Terraform drift check reports resources that Terraform would have to create.

The failure this runbook was written for: the project lost its billing account and
GCP reclaimed infrastructure. The Cloud Run services and secrets survived, but the
global address, forwarding rules, backend services and NEGs, URL maps, proxies, SSL
policy, managed certificate, VPC and serverless subnet, Cloud Router, Cloud NAT and
firewall rules were all gone. Nothing looked wrong from inside Cloud Run, which is
why it was not noticed for days.

The commands below use shell variables. Set them once before you start:

```bash
ENV=dev                         # the tfvars / backend config to use
PROJECT_ID="<your-project-id>"
FLEET_DOMAIN="<your-fleet-domain>"
SERVER=dv360                    # any server path segment, for spot checks
```

## What a healthy, locked fleet returns

With `allow_unauthenticated = false` (the production posture), every service is
bound to a single invoker service account. An anonymous request to
`https://$FLEET_DOMAIN/$SERVER/health` returns **403**, and that is the success
condition: it proves TLS terminated and a live backend applied IAM.

- **403**: healthy and locked.
- **200**: the IAM lock is gone and the fleet answers anonymous callers. That is a
  security regression, not a recovery.
- **TLS error or 502**: the recovery is incomplete.

An org policy that restricts policy members to your own domain
(`iam.allowedPolicyMemberDomains`) also rejects `allUsers`, so an apply with
`allow_unauthenticated = true` fails with "do not belong to a permitted customer".

## Monitoring that catches this

`terraform/modules/monitoring` runs uptime checks against the **fleet domain**, one
per service path, as well as against each service's own `run.app` URL. Checking only
the service URLs misses DNS, the load balancer, path routing and the certificate.
The expected status of every check is derived from `allow_unauthenticated` (403 when
locked), because an uptime checker is an anonymous caller: a check that asserts 200
against a locked fleet fails permanently, and a permanently red check hides a real
outage.

## Recovery

Authenticate as an identity that can apply the root module, then plan and review a
single full apply:

```bash
gcloud auth login
export GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token)
cd terraform
terraform init -backend-config="backend-${ENV}.conf" -reconfigure
terraform plan -var-file="${ENV}.tfvars" -out=recovery.tfplan
terraform show recovery.tfplan    # review before applying
terraform apply recovery.tfplan
rm recovery.tfplan
```

Check before applying that the plan creates load-balancer, monitoring and networking
resources only, and touches no Cloud Run service or secret. Applying the saved plan
file applies exactly what you reviewed.

A saved plan can hold sensitive values in cleartext. Keep the `.tfplan` suffix,
which `terraform/.gitignore` ignores (`*tfplan*`), or write the plan outside the
checkout, and delete it once applied.

### Traps

**`-target` drags in dependencies.** `terraform apply -target=module.monitoring`
looks narrow but pulls in the whole VPC, subnet, router, NAT and firewall set,
because monitoring reads each service module's `cloud_run_service_url` and those
modules depend on networking. Cloud NAT bills hourly. One reviewed full apply is
better than several targeted ones.

**Data-source reads look like creates in plan JSON.** Filtering `resource_changes`
on `actions != ["no-op"]` sweeps in `["read"]` entries, so refreshing
`google_secret_manager_secret` data sources can look like duplicate creates of an
existing secret. Filter on `actions == ["create"]`.

## DNS and certificate cutover

If the global address was recreated it has a new IP, so the DNS record for the fleet
domain must be repointed. If the zone is hosted outside Cloud DNS (for example on
Cloudflare) this is a manual step, and the record must be **DNS-only** (not proxied):
a proxy that terminates TLS stops Google's managed certificate from validating,
because Google cannot see the domain reaching the load balancer.

Before the DNS change, you can verify the load balancer through its HTTP listener,
which needs no certificate:

```bash
NEW_IP="<new-load-balancer-ip>"
curl --resolve "${FLEET_DOMAIN}:80:${NEW_IP}" "http://${FLEET_DOMAIN}/${SERVER}/health"
```

A **301** (the HTTP→HTTPS redirect) proves the forwarding rule, target proxy and URL
map are correct, leaving DNS and certificate timing as the only unknowns.

After the DNS change, expect the certificate's `managed.domainStatus` to read
`FAILED_NOT_VISIBLE` at first. That records validation attempts made before the
record moved and is not terminal; Google retries on its own, typically within
minutes of DNS propagating.

```bash
gcloud compute ssl-certificates describe mcp-fleet-cert \
  --global --project="$PROJECT_ID" \
  --format='value(managed.status,managed.domainStatus)'
```

If it is still failing after about 90 minutes, replace the certificate in stages.
Do not `terraform apply -replace` it in place: the HTTPS proxy references it as its
only certificate, Google Cloud refuses to delete a certificate a proxy still uses,
and the managed certificate has a fixed name, so Terraform cannot create the new
one first. Follow Google's procedure,
[replace an existing SSL certificate](https://docs.cloud.google.com/load-balancing/docs/ssl-certificates/google-managed-certs#replace-an-existing-ssl-certificate),
which in `terraform/modules/fleet-lb/main.tf` takes three reviewed applies, with
waits between them:

1. **Add the replacement beside the current one.** Add a second
   `google_compute_managed_ssl_certificate` resource with a different `name` (for
   example `mcp-fleet-cert-2`) and the same `managed.domains`, and list both in the
   HTTPS proxy's `ssl_certificates`. Plan, review and apply:

   ```bash
   terraform plan -var-file="${ENV}.tfvars" -out=cert-add.tfplan
   terraform show cert-add.tfplan    # only the new certificate and the proxy change
   terraform apply cert-add.tfplan
   rm cert-add.tfplan
   ```

2. **Wait until the replacement is `ACTIVE`, then 30 more minutes.** The old
   certificate keeps serving meanwhile. Google asks for the extra wait so the new
   certificate has reached every load-balancer frontend.

   ```bash
   gcloud compute ssl-certificates describe mcp-fleet-cert-2 \
     --global --project="$PROJECT_ID" \
     --format='value(managed.status,managed.domainStatus)'
   ```

3. **Detach the old certificate.** Remove it from the proxy's `ssl_certificates`
   only; keep its resource block, so this apply cannot delete anything:

   ```bash
   terraform plan -var-file="${ENV}.tfvars" -out=cert-detach.tfplan
   terraform show cert-detach.tfplan # an in-place update of the HTTPS proxy only
   terraform apply cert-detach.tfplan
   rm cert-detach.tfplan
   ```

4. **Wait 10 minutes, then check the replacement is the one being served.** Compare
   the fingerprint the domain presents with the replacement's:

   ```bash
   echo | openssl s_client -connect "${FLEET_DOMAIN}:443" -servername "$FLEET_DOMAIN" 2>/dev/null \
     | openssl x509 -noout -fingerprint -sha256
   gcloud compute ssl-certificates describe mcp-fleet-cert-2 \
     --global --project="$PROJECT_ID" --format='value(certificate)' \
     | openssl x509 -noout -fingerprint -sha256
   ```

   If they differ, stop: put the old certificate back on the proxy and investigate
   before going further.

5. **Delete the old certificate.** Delete its resource block (and point the module's
   `certificate_id` output at the replacement). Nothing references it any more:

   ```bash
   terraform plan -var-file="${ENV}.tfvars" -out=cert-delete.tfplan
   terraform show cert-delete.tfplan # the old certificate's delete only
   terraform apply cert-delete.tfplan
   rm cert-delete.tfplan
   ```

Commit the module change so state and code agree, or the drift check will flag it.

Finally, check every server path returns 403 (see above):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "https://${FLEET_DOMAIN}/${SERVER}/health"
```

If anything outside this repository pins the old IP or uses it in an audience
allowlist, update it too.

## Drift detection

`pnpm run check:terraform-drift "$ENV"` runs a plan and classifies it. The scheduled
workflow (`.github/workflows/terraform-drift.yml`) runs it daily and tracks the
result in a single GitHub issue that it opens, updates, and closes again on a clean
run.

Exit codes: `0` clean, `1` drift, `2` could not check. The last one alerts the same
as drift, because an unchecked environment is exactly how an outage goes unnoticed.

### What it alerts on

`resource_changes` whose action array is `["create"]` or contains `"delete"`:
anything Terraform would have to add, destroy or replace to make live GCP match
state. Each address is labelled by whether `resource_drift` corroborates it (an
external change) or not (likely unapplied config). The label is advisory; the alert
never depends on it, because the plan JSON format does not guarantee that remotely
deleted objects appear in `resource_drift`.

### What it deliberately does not alert on

**Remote mutations that reconcile to an in-place `["update"]`.** If someone widens a
firewall rule by hand, the plan wants to update it back and this check stays silent.
That gap is accepted knowingly: a plan against healthy state carries dozens of
`resource_drift` entries that are pure provider normalization (`null → []`,
`null → {}`, a server-computed certificate `expire_time`, alert-policy `conditions`
reordering). Alerting on those would fire every day, and a check that always fires
is worthless. This one targets the signature of the outage above: resources
vanishing.

`["read"]` actions are tolerated explicitly, for the reason given under Traps.

### If it fires

1. Read the issue. It lists resource addresses, not just a count.
2. Reproduce: `cd terraform && terraform plan -var-file="${ENV}.tfvars"`.
3. Addresses under "changed outside Terraform" mean something mutated GCP. Addresses
   under "not seen by refresh" usually mean config merged but never applied.
4. Do not blind-apply. A targeted apply is not narrow (see Traps).

### Operational prerequisites

The checker authenticates by Workload Identity Federation (`terraform/drift-check.tf`,
gated behind `enable_drift_check_reader`). The tfvars supplied to CI **must set
`enable_drift_check_reader = true`** to match the applied state; otherwise the
checker plans deletion of its own service account on every run and alerts on itself.
The workflow hard-fails with that message.

The same tfvars **must also set `request_state_secret_name`**. Without it the checker
plans the removal of every service's `secretAccessor` grant on that secret (#413), so
the workflow hard-fails on this too. The CI copy of the tfvars does not follow local
edits: after an apply that adds or changes a variable, update the CI secret from the
tfvars that was applied.

It **must also pin `governance_token_mode` and `enable_governance_jti_store`**. Both
default to the hosted posture (`enforce` plus a Firestore jti store, #556), so a tfvars
that omits them plans a Firestore database, its TTL field and a `datastore.user` grant
per service against an environment applied in `warn` (#545). Dev pins `warn` and
`false`; prod pins `enforce` and `true`. The workflow hard-fails if either is missing.

Dev also sets `enable_fleet_lb = false` explicitly: the fleet load balancer was turned
off on 13 Dec 2026, and a CI copy that still enables it plans the whole load balancer
and its uptime checks as creates.
