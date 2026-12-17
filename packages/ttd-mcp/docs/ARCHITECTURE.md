# ttd-mcp Architecture

## Overview

`ttd-mcp` is The Trade Desk MCP server in the Cesteral monorepo. It exposes TTD campaign-management and reporting capabilities through MCP tools over Streamable HTTP (and stdio), using TTD's documented Platform API only: REST (`/v3/...`) and GraphQL (`/graphql`).

Primary goals:

- Provide schema-validated CRUD workflows for core TTD entities.
- Support agent-friendly operations for batch changes and report retrieval.
- Keep each caller's authenticated TTD service graph separate, keyed by session (2025-era clients) or by credential (stateless 2026-07-28 requests).

## Architecture Diagram

```mermaid
flowchart TD
    mcpClient[McpClient] --> transport[StreamableHttpTransport]
    transport --> authLayer[AuthAndSessionLayer]
    authLayer --> sessionStore[SessionServiceStore]
    authLayer --> mcpServer[McpServerInstance]
    mcpServer --> toolRegistry[ToolRegistry]
    toolRegistry --> toolFactory[SharedToolHandlerFactory]
    toolFactory --> ttdService[TtdService]
    toolFactory --> reportingService[TtdReportingService]
    ttdService --> httpClient[TtdHttpClient]
    reportingService --> httpClient
    httpClient --> ttdApi[TTDRestAndGraphqlApis]
    toolRegistry --> resourcesAndPrompts[ResourcesAndPrompts]
```

## Directory Structure

- `src/index.ts` bootstrap entrypoint.
- `src/config/index.ts` typed environment config; `src/config/sandbox-guard.ts` refuses a sandbox run whose base URLs point at production.
- `src/auth/` `TtdTokenAuthStrategy` (reads the `TTD-Auth` header) and `TtdDirectTokenAuthAdapter`.
- `src/mcp-server/server.ts` server data (description, instructions, tool / resource / prompt lists, workflow-id map) passed to the shared `createPlatformMcpServer()`.
- `src/mcp-server/transports/streamable-http-transport.ts` platform config for the shared transport factory.
- `src/mcp-server/tools/definitions/` declarative tool definitions.
- `src/mcp-server/tools/utils/` entity mapping, parent-ID validation, session resolution, dry-run, snapshot capture, GraphQL bulk-job and error helpers.
- `src/mcp-server/resources/` and `src/mcp-server/prompts/` MCP resources and prompts.
- `src/services/ttd/` TTD REST/GraphQL/reporting service layer and rate-limit keys.
- `src/services/session-services.ts` per-session service store; `src/services/session-wiring.ts` builds the services.
- `tests/tools/`, `tests/services/`, `tests/integration/` tool, service and transport tests.

## Core Components

### 1) Streamable HTTP Transport

File: `src/mcp-server/transports/streamable-http-transport.ts`

The transport is the shared factory from `@cesteral/shared`; this file supplies TTD's auth strategy, CORS headers (`TTD-Auth`), retry descriptor and session-service builder.

- Hosts `/mcp`, `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`, and `/.well-known/oauth-protected-resource` (in `jwt` and `oauth` modes).
- Host/Origin checks on `/mcp` (DNS-rebinding protection).
- Auth modes: `ttd-token` (default), `jwt`, `oauth`, `none`.
- Falls back to `TTD_API_TOKEN` from the environment when the request carries no TTD credential (stdio and env-configured deployments).

### 2) MCP Server and Registries

File: `src/mcp-server/server.ts`

- Passes the server's data to `createPlatformMcpServer()`, which registers tools, resources (including the `field-rules://ttd/{entityType}` template and `report-csv://` spill) and prompts in a fixed order.
- Tools go through the shared `registerToolsFromDefinitions`, which standardizes Zod parsing, request context, response formatting, structured errors, telemetry and governance checks.

### 3) Tool Layer

Files: `src/mcp-server/tools/definitions/*.tool.ts`

- 46 tools across CRUD, reporting, MyReports templates and schedules, bulk operations, bid lists, seeds, GraphQL passthrough and bulk jobs, creative upload, preview, pacing, and tool search. The list is in `src/mcp-server/tools/definitions/index.ts`.
- Each tool declares `inputSchema`, `outputSchema`, `logic` and `responseFormatter` (the pacing and tool-search tools come from shared factories).
- Parent hierarchy correctness is enforced via schema-level validation helpers in `src/mcp-server/tools/utils/parent-id-validation.ts`.

### 4) Session Service Graph

Files:

- `src/services/session-services.ts`
- `src/services/session-wiring.ts`
- `src/mcp-server/tools/utils/resolve-session.ts`

Each authenticated caller has a dedicated service graph:

- `TtdHttpClient`
- `TtdService`
- `TtdReportingService`

Tool logic resolves this graph through `resolveSessionServices()`.

### 5) TTD Service Layer

Files:

- `src/services/ttd/ttd-service.ts`
- `src/services/ttd/ttd-http-client.ts`
- `src/services/ttd/ttd-reporting-service.ts`
- `src/services/ttd/rate-limit-keys.ts`

Responsibilities:

- Entity CRUD and list/query operations.
- Batch workflows (bulk create/update/status/archive, bid adjustments).
- GraphQL passthrough and bulk jobs.
- MyReports generation and execution polling.
- Rate limiting and request-context propagation.

## Data Flow

1. Client sends a JSON-RPC request to `POST /mcp`.
2. Transport validates protocol, auth, Host/Origin, and session state.
3. Session services are created or resolved.
4. The registered tool schema validates input.
5. Tool logic calls `TtdService` or `TtdReportingService`.
6. The result returns as MCP content plus `structuredContent`.
7. Telemetry and interaction-log metadata are recorded for the call.

## Entity Hierarchy and Validation Model

Hierarchy source of truth: `src/mcp-server/tools/utils/entity-mapping.ts`.

Current strict parent requirements:

- `advertiser`: none
- `campaign`: `advertiserId`
- `adGroup`: `advertiserId`, `campaignId`
- `creative`, `conversionTracker`: `advertiserId`

Validation helper behavior:

- Reads required parent IDs from mapping metadata.
- Resolves parent IDs from top-level params and/or TTD payload fields.
- Raises actionable schema errors when required parent IDs are missing.

## Security and Operational Controls

- Host/Origin allowlists via `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` (see [HTTP transport security](../../../docs/architecture/http-transport-security.md)).
- Auth modes:
  - `ttd-token` (per-request API token in the `TTD-Auth` header)
  - `jwt`
  - `oauth`
  - `none` (dev/testing)
- Session timeout sweep for 2025-era sessions.
- Rate limiting before outbound TTD calls: one bucket per TTD credential, shared by REST and GraphQL (`TTD_RATE_LIMIT_PER_MINUTE`).
- Sandbox routing (`TTD_USE_SANDBOX=true`) and the production opt-in for `ttd_graphql_mutation_bulk` (`TTD_ALLOW_UNVERIFIED_MUTATION_BULK`).

## Testing Strategy

- **Tool tests (`tests/tools`)**
  - Schema-level validation assertions.
  - Tool logic behavior with mocked services.
  - Wire-request tests that assert the exact upstream method, URL and body.
  - Response formatter checks.
- **Integration tests (`tests/integration`)**
  - `/mcp` session initialization, lifecycle and rebuild.
  - End-to-end transport -> tool -> service mocking path.
  - Error propagation semantics from service failures to MCP responses.
- **Service tests (`tests/services`)**
  - HTTP client and TTD service behavior, retries, rate-limit keys, sandbox guard.

## References

- [README.md](../README.md)
- `src/mcp-server/server.ts`
- `src/mcp-server/transports/streamable-http-transport.ts`
- `src/mcp-server/tools/utils/entity-mapping.ts`
- `src/mcp-server/tools/utils/parent-id-validation.ts`
