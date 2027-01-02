# @cesteral/ttd-mcp

TTD MCP Server - The Trade Desk campaign entity management and reporting via TTD API v3.

## Purpose

Management and reporting server for The Trade Desk. Provides CRUD operations on TTD entities (advertisers, campaigns, ad groups, creatives, conversion trackers), bulk operations, GraphQL passthrough, and report generation via MyReports. Designed for AI agents to manage TTD campaigns programmatically through the Model Context Protocol.

## Features

- **Per-session authentication** via `SessionServiceStore` pattern
- **Direct API token auth** using the `TTD-Auth` header
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class
- **MCP protocol** with Streamable HTTP transport (Hono)
- **Structured output** with `outputSchema` on all tools

## MCP Tools

47 tools: 46 TTD tools plus the generated `ttd_search_tools` discovery tool.

### Core CRUD

| Tool                         | Description                                                                 |
| ---------------------------- | --------------------------------------------------------------------------- |
| `ttd_list_entities`          | List TTD entities with optional filtering and pagination                    |
| `ttd_get_entity`             | Get a single TTD entity by ID                                               |
| `ttd_create_entity`          | Create a new TTD entity                                                     |
| `ttd_update_entity`          | Update an existing TTD entity (PUT)                                         |
| `ttd_delete_entity`          | Retire a TTD entity by ID (sets `Availability=Archived`; no hard delete)    |
| `ttd_validate_entity`        | Validate an entity payload client-side (no API call)                        |
| `ttd_duplicate_entity`       | Copy a campaign's core settings into a new campaign (not live)              |
| `ttd_get_ad_group_locations` | Read the places an ad group delivers to, with their countries (GraphQL)     |
| `ttd_get_campaign_spend`     | Read all-time spend per campaign of an advertiser (GraphQL)                 |
| `ttd_get_pacing_status`      | Compute campaign pacing from caller-supplied spend and flight (no API call) |

### Reporting

`ttd_download_report` accepts the shared bounded report-view params: `mode` (`"summary"` default — headers + counts + 10-row preview, or `"rows"` for a paginated rows page), `columns` (project to selected columns), `offset` (zero-based pagination), and `maxRows` (page size; default 10 for summary, 50 for rows; hard cap 200).

| Tool                          | Description                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `ttd_get_report`              | Generate async report via MyReports V3 API                                        |
| `ttd_download_report`         | Download report CSV and return a bounded view                                     |
| `ttd_submit_report`           | Submit report without waiting (non-blocking)                                      |
| `ttd_check_report_status`     | Single status check for a submitted report                                        |
| `ttd_execute_entity_report`   | Run a dimension-specific report for an advertiser, campaign or ad group (GraphQL) |
| `ttd_get_entity_report_types` | List the entity report types available for an entity and Kokai tile               |
| `ttd_list_report_types`       | List MyReports report types (GraphQL)                                             |
| `ttd_get_report_type_schema`  | Get a report type's fields and metrics (GraphQL)                                  |

### Bulk Operations

| Tool                        | Description                                     |
| --------------------------- | ----------------------------------------------- |
| `ttd_bulk_create_entities`  | Batch create campaigns/ad groups (up to 50)     |
| `ttd_bulk_update_entities`  | Batch update campaigns/ad groups (up to 50)     |
| `ttd_bulk_update_status`    | Batch pause/resume/archive entities (up to 100) |
| `ttd_archive_entities`      | Batch archive entities (up to 100)              |
| `ttd_adjust_bids`           | Batch adjust ad group bid CPMs (up to 50)       |
| `ttd_bulk_manage_bid_lists` | Batch get/update bid lists (up to 50)           |

### Bid Lists

| Tool                  | Description                                                                             |
| --------------------- | --------------------------------------------------------------------------------------- |
| `ttd_manage_bid_list` | Create, get, update, set or delete a single bid list via GraphQL (`delete` is terminal) |

### Audience / Seeds

| Tool              | Description                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `ttd_manage_seed` | Manage audience seeds via GraphQL (`create`, `update`, `get`, `set_default_advertiser`, `attach_to_campaign`) |

### Advanced (GraphQL)

| Tool                          | Description                                             |
| ----------------------------- | ------------------------------------------------------- |
| `ttd_graphql_query`           | Execute GraphQL query/mutation against TTD GraphQL API  |
| `ttd_graphql_query_bulk`      | Submit a bulk GraphQL query job (`createQueryBulk`)     |
| `ttd_graphql_mutation_bulk`   | Submit a bulk GraphQL mutation job (sandbox-only)       |
| `ttd_graphql_bulk_job`        | Poll a GraphQL bulk job's status, errors and result URL |
| `ttd_graphql_cancel_bulk_job` | Cancel a running GraphQL bulk job                       |

### Creatives and Discovery

| Tool               | Description                                                   |
| ------------------ | ------------------------------------------------------------- |
| `ttd_upload_video` | Upload a video and create a TTD-hosted video creative         |
| `ttd_get_context`  | List the partners the token can access (cold-start discovery) |
| `ttd_search_tools` | Search this server's tools by keyword                         |

### MyReports Templates and Schedules

| Tool                           | Description                                                  |
| ------------------------------ | ------------------------------------------------------------ |
| `ttd_create_report_template`   | Create a MyReports template via GraphQL                      |
| `ttd_update_report_template`   | Replace an existing MyReports template via GraphQL           |
| `ttd_get_report_template`      | Retrieve template structure, including result-set column IDs |
| `ttd_list_report_templates`    | List template headers via GraphQL cursor pagination          |
| `ttd_create_template_schedule` | Create a one-time or recurring template schedule via GraphQL |
| `ttd_update_report_schedule`   | Enable or disable an existing report schedule via GraphQL    |
| `ttd_cancel_report_execution`  | Cancel an in-progress report execution via GraphQL           |
| `ttd_rerun_report_schedule`    | Trigger a fresh execution from an existing schedule          |
| `ttd_get_report_executions`    | Retrieve execution history, statuses, and download links     |
| `ttd_create_report_schedule`   | Create a report schedule through the REST endpoint           |
| `ttd_list_report_schedules`    | List existing report schedules                               |
| `ttd_get_report_schedule`      | Get a specific report schedule                               |
| `ttd_delete_report_schedule`   | Delete a report schedule (TTD disables it and keeps it)      |

### Preview

| Tool                 | Description                                     |
| -------------------- | ----------------------------------------------- |
| `ttd_get_ad_preview` | Get preview URL and metadata for a TTD creative |

## GraphQL

TTD exposes a GraphQL API alongside REST at `POST https://desk.thetradedesk.com/graphql`, authenticated with the same `TTD-Auth` token. Introspection is disabled, so the working query patterns, pagination styles, bulk-job flow and known field constraints are served as the MCP resource `graphql-reference://ttd`; read it before writing GraphQL for `ttd_graphql_query`.

- `ttd_get_context` runs the cold-start `partners` query and returns the partner IDs the token can access.
- `ttd_manage_seed` and `ttd_manage_bid_list` wrap the seed and bid-list mutations, so you need not write them by hand.
- `ttd_graphql_mutation_bulk` has never been run against TTD and a mutation job cannot be cancelled, so it refuses production unless the operator sets `TTD_ALLOW_UNVERIFIED_MUTATION_BULK=true`, and it takes at most 25 inputs per call. `ttd_graphql_query` and `ttd_graphql_query_bulk` refuse documents that would submit a bulk mutation job around that guard.
- Bulk job results expire one hour after the job completes.
- GraphQL errors arrive with HTTP 200; the code is in `errors[].extensions.code` (`AUTHENTICATION_FAILURE`, `VALIDATION_FAILURE`, `GRAPHQL_VALIDATION_FAILED`, `RESOURCE_LIMIT_EXCEEDED`, `UNAUTHORIZED_FIELD_OR_TYPE` when a feature such as MyReports is not enabled on the account).

## Supported Entity Types

| Entity Type         | API Path       | ID Field        | Required parent IDs          |
| ------------------- | -------------- | --------------- | ---------------------------- |
| `advertiser`        | `/advertiser`  | `AdvertiserId`  | none (listed by `partnerId`) |
| `campaign`          | `/campaign`    | `CampaignId`    | `advertiserId`               |
| `adGroup`           | `/adgroup`     | `AdGroupId`     | `advertiserId`, `campaignId` |
| `creative`          | `/creative`    | `CreativeId`    | `advertiserId`               |
| `conversionTracker` | `/trackingtag` | `TrackingTagId` | `advertiserId`               |

**Entity Hierarchy:** partner > advertiser > campaign > adGroup. Bid lists and seeds are managed through their own GraphQL tools (`ttd_manage_bid_list`, `ttd_bulk_manage_bid_lists`, `ttd_manage_seed`). The bulk create/update tools accept `campaign` and `adGroup`; `ttd_duplicate_entity` accepts `campaign`.

## Current Status

All listed tools call TTD API v3 (REST) and GraphQL with a TTD API token. Request shapes are checked against TTD's documentation in wire-request tests. How far each tool has been verified against the live API is recorded in `verification.json` and shown in [verification status](../../docs/verification-status.md#ttd-mcp).

## Development

```bash
# Install dependencies
pnpm install

# Run in development mode
pnpm run dev:http

# Build
pnpm run build

# Start production server
pnpm run start

# Type check
pnpm run typecheck

# Lint
pnpm run lint

# Run tests
pnpm run test
```

## Environment Variables

- `TTD_MCP_PORT`: Server port (default: 3003)
- `TTD_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `ttd-token` (default), `jwt`, `oauth`, or `none` (see [HTTP transport security](../../docs/architecture/http-transport-security.md) for `oauth`)
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`
- `TTD_API_TOKEN`: TTD API token for stdio mode or env-based HTTP sessions. In `ttd-token` mode each HTTP request carries its own token in the `TTD-Auth` header
- `TTD_USE_SANDBOX`: `true` routes REST and GraphQL to the TTD Partner Sandbox (`ext-api.sb.thetradedesk.com`); startup fails if an explicit base URL below still points at production
- `TTD_API_BASE_URL`: REST base URL (default: `https://api.thetradedesk.com/v3`)
- `TTD_GRAPHQL_URL`: GraphQL URL (default: `https://desk.thetradedesk.com/graphql`)
- `TTD_RATE_LIMIT_PER_MINUTE`: Requests per minute per TTD credential, shared by REST and GraphQL (default: 60)
- `TTD_REPORT_POLL_INTERVAL_MS`: Report poll interval in ms (default: 2000)
- `TTD_REPORT_MAX_POLL_ATTEMPTS`: Max report poll attempts (default: 60)
- `TTD_ALLOW_UNVERIFIED_MUTATION_BULK`: `true` lets `ttd_graphql_mutation_bulk` run against production

## Architecture

### Key Components

- **`TtdHttpClient`** - HTTP client for TTD API v3, accepts `TtdAuthAdapter`
- **`TtdService`** - Entity CRUD, bulk operations, and GraphQL calls
- **`TtdReportingService`** - Async report generation via MyReports
- **`TtdTokenAuthStrategy`** - Reads direct API tokens from the `TTD-Auth` header
- **`SessionServiceStore`** - Per-session service instances keyed by session ID

### Key Gotchas

- TTD uses PUT for updates, but updates are partial: only the properties you send change, and arrays you send replace the existing array (TTD Foundations §8)
- `AdvertiserId` is required in most entity payloads
- Report generation is async: submit → poll → download CSV
- MyReports templates and schedules are separate concepts; GraphQL is the primary path for template-driven reporting
- There is no hard delete: `ttd_delete_entity` and `ttd_archive_entities` set `Availability=Archived`, which cannot be reversed through this server
- The same `TTD-Auth` token authenticates REST and GraphQL

### Transport

- **Streamable HTTP**: MCP protocol via Hono + the MCP SDK's web-standard transport
- **Health check**: `/health` endpoint

Architecture details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Platform quirks: [CLAUDE.md](CLAUDE.md).

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/the-trade-desk?utm_source=github&utm_medium=package-readme&utm_campaign=ttd-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20The%20Trade%20Desk%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=ttd-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
