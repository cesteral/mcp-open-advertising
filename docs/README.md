# Cesteral Docs

Navigation index for the `docs/` directory. Every file under `docs/` is reachable from this page.

> [!IMPORTANT]
> **Start here for development:** [`../CLAUDE.md`](../CLAUDE.md) covers architecture, commands, tool patterns, and the cross-cutting subsystems. The fleet overview (servers, API versions, tool counts) is in the root [`README.md`](../README.md).

---

## Quick Links

| Document                                                                         | Why you'd open it                              |
| -------------------------------------------------------------------------------- | ---------------------------------------------- |
| [`guides/quickstart.md`](guides/quickstart.md)                                   | Run a connector locally and connect an AI tool |
| [`../CLAUDE.md`](../CLAUDE.md)                                                   | Primary developer guide (repo root)            |
| [`guides/connect-clients.md`](guides/connect-clients.md)                         | Connect Claude Code or Codex to the servers    |
| [`guides/ENV-VARIABLES-GUIDE.md`](guides/ENV-VARIABLES-GUIDE.md)                 | Environment variable reference for all servers |
| [`CROSS_SERVER_CONTRACT.md`](CROSS_SERVER_CONTRACT.md)                           | Standards all management servers must follow   |
| [`guides/mcp-prompts-quick-reference.md`](guides/mcp-prompts-quick-reference.md) | Catalog of every MCP prompt, by server         |
| [`guides/platform-mapping.md`](guides/platform-mapping.md)                       | Platform-to-package mapping and rules          |

---

## Rules moved out of CLAUDE.md

[Server and tool patterns](architecture/server-patterns.md), [auth modes](architecture/auth-modes.md), [entity snapshots](architecture/entity-snapshots.md) and [development notes](guides/development-notes.md).

## Navigation by Audience

### Getting started

| Document                                                                 | Description                                                           |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| [`guides/quickstart.md`](guides/quickstart.md)                           | Self-host a flagship connector, by how much credential setup you have |
| [`guides/connect-clients.md`](guides/connect-clients.md)                 | Connect Claude Code or Codex, with per-server credentials and configs |
| [`guides/client-config-reference.md`](guides/client-config-reference.md) | Generated per-server credentials and Claude Code / Codex configs      |
| [`guides/observability.md`](guides/observability.md)                     | Audit-grade logging: tool-call and tool-failure records               |

### Developers

| Document                                                                                               | Description                                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [`repository-structure.md`](repository-structure.md)                                                   | Repo layout: packages, scripts, evals, infra, CI                                                                                          |
| [`CROSS_SERVER_CONTRACT.md`](CROSS_SERVER_CONTRACT.md)                                                 | Standards all management MCP servers must follow                                                                                          |
| [`guides/ENV-VARIABLES-GUIDE.md`](guides/ENV-VARIABLES-GUIDE.md)                                       | Environment configuration reference for all servers                                                                                       |
| [`guides/platform-mapping.md`](guides/platform-mapping.md)                                             | Platform-to-package mapping and naming rules                                                                                              |
| [`guides/adding-a-new-server.md`](guides/adding-a-new-server.md)                                       | Adding a platform: `pnpm new:server`, the template, what CI checks                                                                        |
| [`architecture/mcp-microservice-topology.md`](architecture/mcp-microservice-topology.md)               | Service topology and inter-server access patterns                                                                                         |
| [`architecture/monorepo-strategy.md`](architecture/monorepo-strategy.md)                               | Why one monorepo, and what stays independent                                                                                              |
| [`architecture/server-card-operational-envelope.md`](architecture/server-card-operational-envelope.md) | The server card's `operational` block: rate limits, retries, rollback                                                                     |
| [`architecture/untrusted-content-marking.md`](architecture/untrusted-content-marking.md)               | How platform text in tool results is marked untrusted                                                                                     |
| [`architecture/platform-facts-ledger.md`](architecture/platform-facts-ledger.md)                       | The ledger of claims about external platforms, and its CI checks                                                                          |
| [`architecture/release-attestation.md`](architecture/release-attestation.md)                           | Release manifest, `definitionHash`, and verification status                                                                               |
| [`verification-status.md`](verification-status.md)                                                     | Generated list of which tools have been run against a live account, and when                                                              |
| [`reviews/`](reviews/)                                                                                 | Per-release `definitionHash` movement reports (`reviews/<yyyy-mm>-<release>-hash-diff.md`, generated by `pnpm generate:hash-diff-report`) |
| [`architecture/governance-runtime.md`](architecture/governance-runtime.md)                             | Decision-token enforce mode and the distributed jti store                                                                                 |
| [`architecture/http-transport-security.md`](architecture/http-transport-security.md)                   | DNS-rebinding protection and server→client message routing                                                                                |
| [`architecture/tool-failure-logging.md`](architecture/tool-failure-logging.md)                         | `tool_failure` records, destinations, redaction                                                                                           |
| [`architecture/report-csv-spill.md`](architecture/report-csv-spill.md)                                 | Spilling large report CSVs to GCS                                                                                                         |
| [`architecture/evals.md`](architecture/evals.md)                                                       | Tool-search ranking and cross-server routing evals                                                                                        |
| [`architecture/stateless-serving.md`](architecture/stateless-serving.md)                               | Serving 2025-era sessions and stateless 2026-07-28 requests on one endpoint                                                               |
| [`architecture/confirmation-mrtr.md`](architecture/confirmation-mrtr.md)                               | Destructive-operation confirmation over multi round-trip requests                                                                         |
| [`architecture/tool-hints.md`](architecture/tool-hints.md)                                             | The rules for each tool's MCP annotation hints                                                                                            |
| [`architecture/write-outcome.md`](architecture/write-outcome.md)                                       | How a write tool reports what its write did                                                                                               |
| [`architecture/creative-asset-resolution.md`](architecture/creative-asset-resolution.md)               | How a governed creative upload gets its bytes                                                                                             |
| [`../scripts/README.md`](../scripts/README.md)                                                         | Deployment and bootstrap scripts                                                                                                          |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md)                                                             | Contribution workflow                                                                                                                     |

### MCP prompts

| Document                                                                         | Description                          |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| [`guides/mcp-prompts-quick-reference.md`](guides/mcp-prompts-quick-reference.md) | Catalog of all available MCP prompts |

### Governance

| Document                                                                                                 | Description                                                       |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [`governance/GOVERNANCE-OVERVIEW.md`](governance/GOVERNANCE-OVERVIEW.md)                                 | Governance scope and operating model                              |
| [`governance/decision-token-rollout-and-rotation.md`](governance/decision-token-rollout-and-rotation.md) | Decision-token warn → enforce rollout and secret rotation runbook |
| [`governance/telemetry-governance.md`](governance/telemetry-governance.md)                               | Telemetry contract for tool execution spans                       |

### Deployment & operations

| Document                                                                             | Description                                                                            |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [`guides/publishing.md`](guides/publishing.md)                                       | Publishing to Artifact Registry, npm and the MCP Registry                              |
| [`guides/comparing-releases.md`](guides/comparing-releases.md)                       | Comparing two releases before the review of a new one                                  |
| [`guides/deployment-instructions.md`](guides/deployment-instructions.md)             | Self-hosting deployment guide                                                          |
| [`guides/first-deploy-checklist.md`](guides/first-deploy-checklist.md)               | One-time bootstrap of a fresh GCP project                                              |
| [`guides/secret-collection-sheet.md`](guides/secret-collection-sheet.md)             | Secret Manager values reference                                                        |
| [`runbooks/load-balancer-recovery.md`](runbooks/load-balancer-recovery.md)           | Recovering the fleet load balancer, and the Terraform drift check                      |
| [`runbooks/re-record-live-verification.md`](runbooks/re-record-live-verification.md) | Re-recording live verification after a tool definition changes                         |
| [`runbooks/hosted-fleet-release.md`](runbooks/hosted-fleet-release.md)               | Rolling the hosted Cloud Run fleet to a release tag, and fixing the drift check secret |
| [`architecture/on-demand-production.md`](architecture/on-demand-production.md)       | Choosing connectors, scale to zero, and checks before activating production            |
| [`../ROADMAP.md`](../ROADMAP.md)                                                     | Roadmap                                                                                |
| [`../terraform/README.md`](../terraform/README.md)                                   | Terraform for the Cloud Run fleet                                                      |

### Per-package docs

Package-specific docs live next to the package, not here. Each server with platform quirks also has a `packages/<server>/CLAUDE.md`, which Claude Code loads when working in that package; the root [`CLAUDE.md`](../CLAUDE.md) lists them.

| Package                                                                                                          | Docs                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`dv360-mcp`](../packages/dv360-mcp/docs/)                                                                       | Architecture, Claude Desktop, OAuth user and service-account setup, [write outcome](../packages/dv360-mcp/docs/write-outcome.md), and the [OpenAPI schema extraction spec](../packages/dv360-mcp/docs/openapi-schema-extraction-spec.md) (implemented for dv360-mcp only)                                                                                                                                                                                                         |
| [`ttd-mcp`](../packages/ttd-mcp/docs/)                                                                           | [Architecture notes](../packages/ttd-mcp/docs/ARCHITECTURE.md), [write outcome](../packages/ttd-mcp/docs/write-outcome.md)                                                                                                                                                                                                                                                                                                                                                        |
| [`dbm-mcp`](../packages/dbm-mcp/docs/)                                                                           | [Architecture](../packages/dbm-mcp/docs/ARCHITECTURE.md), [OAuth user setup (stdio)](../packages/dbm-mcp/docs/OAUTH_USER_SETUP.md)                                                                                                                                                                                                                                                                                                                                                |
| [`amazon-dsp-mcp`](../packages/amazon-dsp-mcp/docs/)                                                             | Vendor API reference copies, [write outcome](../packages/amazon-dsp-mcp/docs/write-outcome.md)                                                                                                                                                                                                                                                                                                                                                                                    |
| `cm360-mcp`, `gads-mcp`, `linkedin-mcp`, `msads-mcp`, `pinterest-mcp`, `sa360-mcp`, `snapchat-mcp`, `tiktok-mcp` | Write outcome: [cm360](../packages/cm360-mcp/docs/write-outcome.md), [gads](../packages/gads-mcp/docs/write-outcome.md), [linkedin](../packages/linkedin-mcp/docs/write-outcome.md), [msads](../packages/msads-mcp/docs/write-outcome.md), [pinterest](../packages/pinterest-mcp/docs/write-outcome.md), [sa360](../packages/sa360-mcp/docs/write-outcome.md), [snapchat](../packages/snapchat-mcp/docs/write-outcome.md), [tiktok](../packages/tiktok-mcp/docs/write-outcome.md) |

---

## Brand assets

[`logos/`](logos/) holds the platform SVGs used by the root README.
