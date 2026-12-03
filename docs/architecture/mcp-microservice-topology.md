# MCP Microservice Topology

This document defines the service-access pattern for the open-source Cesteral MCP servers and how that connector fleet relates to the hosted `Cesteral Intelligence` product.

## Goals

- Keep each MCP server independently deployable and consumable as a microservice.
- Preserve a fully self-hostable OSS connector fleet.
- Enable AI clients or higher-order systems to orchestrate workflows across multiple MCP servers.
- Make the hosted product layer additive rather than a replacement for the connector architecture.

## Access Patterns

### 1) Direct Client Orchestration (Default)

Clients connect directly to one or more MCP servers:

- `dbm-mcp`
- `dv360-mcp`
- `ttd-mcp`
- `gads-mcp`
- `meta-mcp`
- `linkedin-mcp`
- `tiktok-mcp`
- `cm360-mcp`
- `sa360-mcp`
- `pinterest-mcp`
- `snapchat-mcp`
- `amazon-dsp-mcp`
- `msads-mcp`

Use this mode when clients can manage multi-step logic and retries.

### 2) Hosted Product Orchestration

`Cesteral Intelligence` may call multiple MCP servers internally and return one consolidated result to the hosted product experience.

Use this mode when centralized guardrails are required:

- policy enforcement
- retry/circuit-breaker behavior
- cross-server correlation and auditing
- tenant-aware connector configuration
- approval and governance workflows

At launch, this hosted-product mode is based on a **Cesteral-operated MCP fleet**. Customer-hosted MCP servers remain valid in OSS, but are out of scope for the initial hosted product surface.

## Contract and URI Guidance

- Keep workflow IDs portable and server-agnostic.

### Resource URIs

A client connected to several servers sees one flat resource space, so every resource URI in the fleet is namespaced by the server that serves it (#235). The authority of the URI is the server's tool prefix (registry `tool_prefix`, the same prefix every tool name starts with):

- `{kind}://{prefix}` for a single document: `entity-hierarchy://ttd`, `reporting-reference://tiktok`, `server-capabilities://meta`.
- `{kind}://{prefix}/{item}` for a collection, with `/all` for the aggregate where one exists: `entity-schema://gads/campaign`, `entity-schema://gads/all`, `field-rules://msads/{entityType}`, `report-csv://amazon_dsp/{id}`.

A kind keeps the same shape on every server (`entity-schema` is always a collection, `entity-hierarchy` always a single document), so swapping the prefix is all it takes to read the same kind from another platform. There are no aliases and no un-namespaced URIs.

| Server           | Resource URIs                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dbm-mcp`        | `metric-types://dbm/{all,category/{category}}`, `filter-types://dbm/{all,category/{category}}`, `query-examples://dbm`, `report-types://dbm`, `compatibility-rules://dbm`                       |
| `dv360-mcp`      | `entity-schema://dv360/{entityType}`, `entity-fields://dv360/{entityType}`, `entity-examples://dv360/{entityType}`, `targeting-types://dv360`, `targeting-schema://dv360/{targetingType}`       |
| `ttd-mcp`        | `entity-schema://ttd/…`, `entity-examples://ttd/…`, `field-rules://ttd/{entityType}`, `entity-hierarchy://ttd`, `reporting-reference://ttd`, `graphql-reference://ttd`, `report-csv://ttd/{id}` |
| `gads-mcp`       | `entity-schema://gads/…`, `entity-examples://gads/…`, `entity-hierarchy://gads`, `gaql-reference://gads`, `insights-reference://gads`                                                           |
| `meta-mcp`       | `entity-schema://meta/…`, `entity-examples://meta/…`, `field-rules://meta/{entityType}`, `entity-hierarchy://meta`, `insights-reference://meta`, `targeting-reference://meta`                   |
| `linkedin-mcp`   | `entity-schema://linkedin/…`, `entity-examples://linkedin/…`, `entity-hierarchy://linkedin`, `analytics-reference://linkedin`, `targeting-reference://linkedin`                                 |
| `tiktok-mcp`     | `entity-schema://tiktok/…`, `entity-examples://tiktok/…`, `entity-hierarchy://tiktok`, `reporting-reference://tiktok`, `targeting-reference://tiktok`, `report-csv://tiktok/{id}`               |
| `cm360-mcp`      | `entity-schema://cm360/…`, `entity-examples://cm360/…`, `entity-hierarchy://cm360`, `reporting-reference://cm360`, `targeting-reference://cm360`                                                |
| `sa360-mcp`      | `entity-schema://sa360/…`, `entity-examples://sa360/…`, `entity-hierarchy://sa360`, `query-reference://sa360`, `conversion-reference://sa360`, `insights-reference://sa360`                     |
| `pinterest-mcp`  | `entity-schema://pinterest/…`, `entity-examples://pinterest/…`, `entity-hierarchy://pinterest`, `reporting-reference://pinterest`, `report-csv://pinterest/{id}`                                |
| `snapchat-mcp`   | `entity-schema://snapchat/…`, `entity-examples://snapchat/…`, `entity-hierarchy://snapchat`, `reporting-reference://snapchat`, `report-csv://snapchat/{id}`                                     |
| `amazon-dsp-mcp` | `entity-schema://amazon_dsp/…`, `entity-examples://amazon_dsp/…`, `entity-hierarchy://amazon_dsp`, `reporting-reference://amazon_dsp`, `report-csv://amazon_dsp/{id}`                           |
| `msads-mcp`      | `entity-schema://msads/…`, `entity-examples://msads/all`, `field-rules://msads/{entityType}`, `entity-hierarchy://msads`, `reporting-reference://msads`, `report-csv://msads/{id}`              |

Every server also serves `server-capabilities://{prefix}`, and every server but dv360 `tool-examples://{prefix}/all`. `registry.json` lists each server's resources.

`scripts/lib/resource-uri-namespacing.test.mjs` holds the scheme in CI: every URI and template a server registers has that server's tool prefix as its authority, no URI or template is registered by two servers, every resource URI named in instructions, tool descriptions, prompts or resource text is one some server serves, and every `registry.json` resource is one its server serves.

## Versioning and Compatibility

- Server runtime versions should be exposed from package metadata (not hardcoded constants).
- Breaking URI/resource changes require migration notes and versioning.

## Near-Term Hardening Checklist

### P0

- Align CI/CD and Terraform to deploy all 13 MCP servers independently.
  - **Status**: ✅ Complete — deployment coverage now includes the full 13-server fleet.
- Keep docs and architecture diagrams consistent with actual deployable services and the OSS vs hosted-product split.

### P1

- ✅ Done (#235) — Every resource URI is namespaced by its server's tool prefix, renamed outright with no aliases; see [Resource URIs](#resource-uris).
- 🚧 Not started — Standardize service compatibility metadata exposed to clients.
- 🚧 Not started — Ensure per-service telemetry identity (`service.name`) and cross-server trace propagation conventions.

### P2

- Standardize how `Cesteral Intelligence` interacts with the hosted MCP fleet without changing the OSS connector contract.
- Add explicit tenant/scope enforcement strategy at the hosted product layer, with lightweight connector-side authorization where needed.
