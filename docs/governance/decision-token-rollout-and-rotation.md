# Decision-Token Rollout & Secret Rotation Runbook

How the governance **decision token** is configured, rolled out (warn → enforce),
and rotated across the governance layer and these servers. This is an operational runbook — the
verification mechanism itself is already wired and tested; nothing here requires
code changes.

## What the decision token is

A short-lived signed JWT (HS256) the **governance layer** (Cesteral Intelligence,
the hosted product) mints after a write clears admission + guardrails, and attaches
to the connector call as the `X-Cesteral-Decision-Token` header. The **MCP server**
(this repo, open source) verifies it before executing the write, binding the call
to the exact governance decision.

| Claim            | Meaning                                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sub`            | Tenant (orgId or userId)                                                                                                                                        |
| `contractId`     | `<slug>.<tool>.v<n>` of the admitted write                                                                                                                      |
| `definitionHash` | SHA-256 of the tool definition (`@cesteral/contract-hash`)                                                                                                      |
| `actionHash`     | SHA-256 of the executable write args (`@cesteral/contract-hash`)                                                                                                |
| `hashAlg`        | Optional — the canonicalization both hashes were computed under: `cesteral-c14n-v1` (absent means this) or `rfc8785`. Must equal the manifest entry's `hashAlg` |
| `approvalId`     | Optional — set when the write passed an approval gate                                                                                                           |
| `iat` / `exp`    | Issued-at / expiry (default TTL 120s)                                                                                                                           |
| `jti`            | Unique id; consumed exactly once (replay protection)                                                                                                            |

Issuer `cesteral-intelligence`, audience `mcp-open-advertising` (fixed claim values in `packages/shared/src/governance/decision-token.ts`).

## Where each half is configured (the product boundary)

The two halves live in different codebases **on purpose**:

| Concern                                                                   | Lives in                    | Why                                                                                               |
| ------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| **Mint** + hold/rotate the signing secret + per-org `AttestedWritePolicy` | the governance layer        | Minting is a governance decision; the secret and per-tenant policy are product state.             |
| **Verify** (`GOVERNANCE_TOKEN_MODE`)                                      | the MCP servers (this repo) | Verification physically runs in the server process, so the mode is necessarily a server-side env. |

Key rule: **the server _code_ default depends on where it runs** (`resolveTokenMode`
Tier-3 fallback, `HOSTED_DEFAULT_TOKEN_MODE`, pinned by `config.test.ts`): `off` on
stdio / self-host, `enforce` on a hosted deployment (`K_SERVICE` set, i.e. Cloud
Run). An open-source / self-hosted server that isn't part of a Cesteral deployment
stays neutral. A hosted server with no mode configured refuses any governed write
without a valid decision token, so it is never silently ungoverned; a hosted
`enforce` also needs the signing secret and the Firestore jti store
([governance-runtime.md](../architecture/governance-runtime.md)). Any explicit tier,
including `GOVERNANCE_TOKEN_MODE=off`, still wins. This repo's Terraform keeps an
explicit `governance_token_mode` pin so merging the code default changes nothing
deployed. **Owner ruling, 23 Dec 2026: an operational hosted deployment runs
`enforce` with the Firestore jti store.** It supersedes the 19 Dec 2026 ruling that
pinned dev to `warn` (#545), which was a time-limited exception while no one used the
fleet; `terraform/dev.tfvars.example` now pins `enforce` and the jti store, as the prod
example already did. An integration that depends on the fleet stays unavailable until
enforcement, identity and replay protection are verified (the runbook
[hosted-fleet-release.md](../runbooks/hosted-fleet-release.md) lists the checks).
**Flipping a fleet still at `warn` is setting that variable to `""` or
`"enforce"`**, and a connector that is not ready is held back with
`governance_token_mode_overrides = { "<package>" = "warn" }`. Set
`enable_governance_jti_store = true` first: it wires `GOVERNANCE_JTI_STORE=firestore` and
the runtime service accounts' `roles/datastore.user`, and `terraform plan` refuses any
service that resolves to `enforce` without it, because such a service would refuse to boot.

Decision-token mode is **fleet-global** (one setting per deployment). Per-tenant
governance strictness is a separate axis handled by the governance layer's
per-org `AttestedWritePolicy` (the attestation admission gate) — do not conflate
the two.

## Enforcement modes

`GOVERNANCE_TOKEN_MODE` (and the per-server / per-contract overrides below) take
`off | warn | enforce`, resolved per-contract by `resolveTokenMode()`
(`packages/shared/src/governance/config.ts`):

- **`off`** — verification skipped. Server behaves exactly as if governance did
  not exist. The code default off-hosted; set explicitly, it also wins on a
  hosted deployment.
- **`warn`** — verify every binding and log the verdict
  (`logDecisionTokenVerdict`), but **never block**. Missing/invalid tokens surface
  as `warn` audit lines; the write still runs.
- **`enforce`** — reject any write whose token does not verify (HTTP 401,
  `JsonRpcErrorCode.Unauthorized`).

Effect-class writes (uploads, report schedules, conversion uploads, bulk jobs) take
the same path as entity writes: the connector resolves a mode for them with
`resolveTokenMode()` and verifies the token identically, because the check is
`writeClass`-agnostic. Under `enforce`, an effect write with a missing or invalid
token is rejected; under `warn` it is verified and logged but runs. This is pinned
by the effect-class cases in
`packages/shared/tests/utils/tool-handler-factory-governance.test.ts`. Whether the
governance layer mints a token for a particular effect write is that layer's
admission policy, not something the connector decides.

Three-tier precedence lets a large rollout be staged without an all-or-nothing
flip:

```
per-contract list  >  per-server (GOVERNANCE_TOKEN_MODE_<SLUG>)  >  global (GOVERNANCE_TOKEN_MODE)  >  default (enforce if K_SERVICE is set, else off)
```

- `GOVERNANCE_TOKEN_MODE_<SLUG>` — e.g. `GOVERNANCE_TOKEN_MODE_META=enforce`.
  `<SLUG>` is the **contract** platform slug, the first segment of the
  `contractId`, upper-cased. It is not the server or package name: gads-mcp's
  contracts are `google_ads.*`, so its override is
  `GOVERNANCE_TOKEN_MODE_GOOGLE_ADS`, and `GOVERNANCE_TOKEN_MODE_GADS` matches
  nothing. Every governed tool on a server shares one slug (ratcheted in
  `scripts/lib/contract-id-invariant.test.mjs`, #235), so one override covers the
  whole server:

  | Server         | Override suffix |
  | -------------- | --------------- |
  | amazon-dsp-mcp | `AMAZON_DSP`    |
  | cm360-mcp      | `CM360`         |
  | dv360-mcp      | `DV360`         |
  | gads-mcp       | `GOOGLE_ADS`    |
  | linkedin-mcp   | `LINKEDIN_ADS`  |
  | meta-mcp       | `META`          |
  | msads-mcp      | `MSADS`         |
  | pinterest-mcp  | `PINTEREST`     |
  | sa360-mcp      | `SA360`         |
  | snapchat-mcp   | `SNAPCHAT`      |
  | tiktok-mcp     | `TIKTOK`        |
  | ttd-mcp        | `TTD`           |

  dbm-mcp has no governed tools.

- `GOVERNANCE_TOKEN_MODE_ENFORCE_CONTRACTS` / `_WARN_CONTRACTS` / `_OFF_CONTRACTS`
  — comma-separated `contractId` lists, highest precedence.

## Rollout sequence

1. **Land warn (this repo).** Done earlier: the hosted fleet verified and logged
   without blocking. Superseded: the terraform default is now `enforce` with
   `enable_governance_jti_store = true` (owner ruling, 17 Dec 2026: enforce is
   required for the restricted launch and no warn exception is granted). The
   plan refuses an enforcing fleet without the jti store or the signing secret.
   Steps 2 to 4 below are the order for validating one connector before the
   fleet apply; they no longer describe a standing warn state.
2. **Provision the shared secret** (see below). Until then,
   warn-mode verdicts read `SECRET_UNCONFIGURED` / `MISSING_TOKEN` — expected and
   non-blocking.
3. **Confirm end-to-end parity** — watch `decision_token_verification` audit
   logs: a governance-minted token should produce `ok: true` with
   `definitionHashVerified: true` for tools whose release manifest is installed.
   Investigate any `*_MISMATCH` (see Parity below).
4. **Stage enforce per-contract.** Add proven contracts to
   `GOVERNANCE_TOKEN_MODE_ENFORCE_CONTRACTS` (terraform:
   `governance_token_enforce_contracts = [...]`), widen over time, then flip
   the per-server or global mode to `enforce`.

## Secret provisioning

The signing secret is shared: the governance layer signs with it, the servers
verify with it. It is **not** a platform credential — keep it in its own Secret
Manager entry.

- Server env vars (read by the verifier):
  - `GOVERNANCE_DECISION_TOKEN_SECRET` — current secret (required for warn/enforce
    to do anything; empty ⇒ `SECRET_UNCONFIGURED`, fail-closed under enforce).
  - `GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS` — optional, accepted during
    rotation.
- Wire them via the **dedicated fleet-wide terraform variables** (threaded to
  every `mcp-service` module), not the per-service `secret_env_vars` maps — a
  secret named in `secret_env_vars` is _created and owned_ by that service's
  module, and the decision-token secret is one shared container that 13
  services (plus the governance layer's mint side) reference. Example
  (`*.tfvars`):

  ```hcl
  governance_token_secret_name = "governance-decision-token-secret"
  # only while a rotation is in flight (the secret must hold a version):
  # governance_token_secret_previous_name = "governance-decision-token-secret-previous"
  ```

  Each service module wires the env var(s) from the existing secret and grants
  its runtime SA `roles/secretmanager.secretAccessor` on it. The container is
  provisioned out-of-band (gcloud / console); terraform fails the plan if it
  does not exist, and Cloud Run revision deploys fail if it holds no version —
  so set the secret _value_ before wiring an environment.

- The governance layer reads the **same** value as `GOVERNANCE_DECISION_TOKEN_SECRET`
  (its mint side). Both must point at the same Secret Manager value.

## Secret rotation

Rotation is zero-downtime via the `current` / `previous` pair and an optional
`kid` token header. The verifier: with a `kid`, it tries **only** the matching
secret (`current` or `previous`, no fallback); without a `kid`, it tries
`current` then `previous`.

1. **Stage the new secret as current, old as previous.**
   - Servers: set `GOVERNANCE_DECISION_TOKEN_SECRET = <new>` and
     `GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS = <old>` (terraform: put the
     old value in the `governance_token_secret_previous_name` container and
     set the variable). Deploy.
   - Both old and new tokens now verify.
2. **Cut governance over to minting with the new secret.** If the mint side
   stamps `kid: "current"`, tokens are pinned to the new secret explicitly;
   un-`kid`'d tokens still work via the `current`-then-`previous` walk.
3. **Drain.** Wait past the token TTL (default 120s; use a comfortable margin,
   e.g. 15 min) so no in-flight token was signed with the old secret.
4. **Retire the old secret.** Remove `GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS`
   from the servers and delete the old Secret Manager version.

Coordinate steps 1→2 so the mint side never signs with a secret the servers do
not yet hold. Always add the new secret to the servers (step 1) **before** the
governance layer starts signing with it (step 2).

## Parity with the governance layer

For a minted token to verify, these must match bit-for-bit between the
governance layer and the servers. The hashes and the `contractId` are guaranteed
by the shared `@cesteral/*` packages both sides use; the rest is the token
contract:

- **`actionHash`** — both sides hash the canonical executable args with
  `@cesteral/contract-hash` (`hashActionInput` over `canonicalizeExecutableArgs`).
  Same package, same `__`-prefix + `executableArgsExclude` stripping ⇒ identical.
- **`definitionHash`** — both sides use `@cesteral/contract-hash`
  `computeDefinitionHash`; the server resolves the _expected_ hash from the
  installed release manifest, whose shape is `@cesteral/contract-schema`'s
  `cesteralManifestSchema`. Bare lowercase hex, no prefix, on both sides.
- **`contractId`** — `@cesteral/contract-schema` `deriveContractId` is the single
  composer; the annotation's declared id is refined against it.
- **`hashAlg`** — see [Hash algorithms](#hash-algorithms) below. The two sides must
  also agree on _which_ canonicalization produced the hashes above.
- **Token format** — claims, HS256, issuer `cesteral-intelligence`, audience
  `mcp-open-advertising`, default 120s TTL. Pinned by
  `packages/shared/tests/governance/decision-token.test.ts` against a reference
  mint.

A genuine end-to-end test (governance mint → connector verify in one process)
needs both codebases and cannot live in this repo alone; the shared-hash +
token-format pins above are the contract that keeps the two sides identical.
Treat any steady-state `CONTRACT_MISMATCH` / `DEFINITION_HASH_MISMATCH` /
`ACTION_HASH_MISMATCH` / `HASH_ALG_MISMATCH` verdict as a parity regression to
investigate before moving a contract to `enforce`.

## Hash algorithms

`definitionHash` and `actionHash` are SHA-256 over canonical JSON, and there are two
canonicalizations (`@cesteral/contract-hash`, names owned by
`@cesteral/contract-schema`):

| `hashAlg`          | Meaning                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cesteral-c14n-v1` | The original. Sorts keys, then lets `JSON.stringify` emit them, so the JS engine puts integer-like keys first (`{"9":…,"10":…,"-1":…}`). Frozen: every hash minted before the field existed is this. **Absent means this one.** |
| `rfc8785`          | RFC 8785 (JCS): properties in UTF-16 code-unit order (`{"-1":…,"10":…,"9":…}`). Reproducible in any language from the RFC.                                                                                                      |

They produce identical bytes for every value without an order-sensitive object. When
`rfc8785` was added, no tool definition in the fleet hashed differently under the two,
so switching did not change any `definitionHash`. `actionHash` hashes runtime arguments, so
it can differ for a call carrying a map keyed by numeric ids; the audit field
`orderSensitiveArgs` reports how often.

**One algorithm per call, chosen by the signed token.** The verifier checks the
signature, reads the signed `hashAlg` claim (absent = `cesteral-c14n-v1`; a non-string
is `MALFORMED_TOKEN`; an unknown name is `UNSUPPORTED_HASH_ALG`), and hashes the
executable args under exactly that algorithm. It never tries both, and it never reads
the JWT header. The header is not signed payload.

**The manifest entry's algorithm must equal the token's.** A manifest entry may carry
`hashAlg`, stating how its precomputed `definitionHash` was computed (absent =
`cesteral-c14n-v1`). If the token's and the entry's differ, the verdict is
`HASH_ALG_MISMATCH`, checked before the hashes are compared, so a hash is never
compared against one computed another way. A manifest entry whose `hashAlg` this build
does not recognise is treated as unresolved (fails closed under `enforce`).

**Consequence for the minter:** the algorithm is a property of the _release_, not a
global switch. Governance reads the `hashAlg` of the manifest entry it attested and
stamps that same value on the token, computing `actionHash` under it. Governance learns a
server's algorithm only when its bake of the pinned `@cesteral/*-mcp` manifests is
regenerated and deployed (per [#271](https://github.com/cesteral/mcp-open-advertising/issues/271);
there is no live manifest read), so the algorithm follows the release only after that step.
Either order breaks for a while: a server publishing `rfc8785` before governance re-bakes
gets legacy tokens, and governance re-baking before the server ships sends `rfc8785` to a
legacy server. Both answer `HASH_ALG_MISMATCH`, and under `enforce` that is a full write
outage for that server that governance cannot detect (the hashes do not change, so its
trust state stays `attested`). A governance build that predates the field strips it and
fails the same way. Cut a server over only while its contracts are in `warn` or `off`, and
confirm `HASH_ALG_MISMATCH` has stopped in the verdict logs before moving them to `enforce`.
