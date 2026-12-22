# @cesteral/msads-mcp

Microsoft Advertising MCP Server - campaign management and reporting via Microsoft Advertising API v13 JSON endpoints.

## Purpose

Management and reporting server for Microsoft Advertising (Bing Ads). Provides
full CRUD operations on campaigns, ad groups, ads, keywords, budgets, ad
extensions, audiences, and labels. Includes async reporting with configurable
aggregation, Google Ads import via ImportJobs API, and ad extension management.
Designed for AI agents to manage Microsoft Ads campaigns programmatically
through the Model Context Protocol.

## Features

- **Per-session Bearer token auth** via `MsAdsBearerAuthStrategy`
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class
- **Structured logging** via Pino
- **Google Ads import** via ImportJobs API

## MCP Tools

28 tools: 27 Microsoft Advertising tools plus the generated `msads_search_tools` discovery tool.

### Core CRUD

| Tool                  | Description                                        |
| --------------------- | -------------------------------------------------- |
| `msads_list_entities` | List entities by account or parent (no pagination) |
| `msads_get_entity`    | Get a single entity by ID                          |
| `msads_create_entity` | Create a new entity                                |
| `msads_update_entity` | Update an existing entity                          |
| `msads_delete_entity` | Permanently delete entities                        |
| `msads_list_accounts` | List accessible ad accounts                        |

### Reporting

All reporting tools below accept the shared bounded report-view params: `mode` (`"summary"` default — headers + counts + 10-row preview, or `"rows"` for a paginated rows page), `columns` (project to selected columns), `offset` (zero-based pagination), and `maxRows` (page size; default 10 for summary, 50 for rows; hard cap 200).

| Tool                          | Description                                    |
| ----------------------------- | ---------------------------------------------- |
| `msads_get_report`            | Submit and download async report (blocking)    |
| `msads_submit_report`         | Submit async report (non-blocking)             |
| `msads_check_report_status`   | Check report status                            |
| `msads_download_report`       | Download and parse report results              |
| `msads_get_report_breakdowns` | Async report with additional breakdown columns |

### Bulk Operations

| Tool                         | Description           |
| ---------------------------- | --------------------- |
| `msads_bulk_create_entities` | Batch create entities |
| `msads_bulk_update_entities` | Batch update entities |
| `msads_bulk_update_status`   | Batch status updates  |
| `msads_adjust_bids`          | Batch bid adjustments |

### Specialized

| Tool                          | Description                                        |
| ----------------------------- | -------------------------------------------------- |
| `msads_manage_ad_extensions`  | Manage ad extensions (sitelinks, callouts, etc.)   |
| `msads_manage_criterions`     | Manage targeting criterions                        |
| `msads_search_targeting`      | Static age/gender/device enum values (no API call) |
| `msads_get_ad_details`        | Get stored ad details (copy, URLs, status)         |
| `msads_validate_entity`       | Validate entity payload                            |
| `msads_import_from_google`    | Import campaigns from Google Ads                   |
| `msads_duplicate_entity`      | Copy a campaign (always created `Paused`)          |
| `msads_get_targeting_options` | Static criterion values for `manage_criterions`    |
| `msads_get_pacing_status`     | Client-side pacing calculator (no API call)        |
| `msads_search_tools`          | Rank this server's tools against a query           |

### Report Schedules (not supported by the platform)

The Reporting API v13 exposes only `GenerateReport/Submit` and `GenerateReport/Poll`; `ReportRequest` has no `Schedule` element. These tools stay registered so tool lists do not churn, but none of them schedules, lists or deletes anything.

| Tool                           | Behaviour                                          |
| ------------------------------ | -------------------------------------------------- |
| `msads_create_report_schedule` | Always fails without calling Microsoft Advertising |
| `msads_list_report_schedules`  | Returns guidance only                              |
| `msads_delete_report_schedule` | Always fails without calling Microsoft Advertising |

## Supported Entity Types

| Entity Type   | API Service Path  | Parent Entity | Batch Limit | Notes                                                     |
| ------------- | ----------------- | ------------- | ----------- | --------------------------------------------------------- |
| `campaign`    | `/Campaigns/*`    | Account       | 100         | Top-level entity; inline `DailyBudget` or a shared budget |
| `adGroup`     | `/AdGroups/*`     | Campaign      | 1000        | Requires parent `CampaignId`                              |
| `ad`          | `/Ads/*`          | Ad Group      | 50          | Requires parent `AdGroupId`                               |
| `keyword`     | `/Keywords/*`     | Ad Group      | 1000        | Requires parent `AdGroupId`                               |
| `budget`      | `/Budgets/*`      | Account       | 100         | Shared budgets; create before campaigns                   |
| `adExtension` | `/AdExtensions/*` | Account       | 100         | Sitelinks, callouts, structured snippets, etc.            |
| `audience`    | `/Audiences/*`    | Account       | 100         | Remarketing lists, custom audiences                       |
| `label`       | `/Labels/*`       | Account       | 100         | For organizing and filtering entities                     |

**Entity Hierarchy:** Account > Budget > Campaign > Ad Group > Ad / Keyword

## Current Status

The tools call the Microsoft Advertising API v13 JSON endpoints. Request shapes are checked against the MicrosoftDocs/Advertising reference (see `tests/tools/msads-wire-requests.test.ts`), but no tool has been exercised against a live account, so every governed tool is at `declared` verification.

- The stdio transport takes a static `MSADS_ACCESS_TOKEN` and has no refresh-token flow; an access token expires after the `expires_in` seconds returned with it (MicrosoftDocs `authentication-oauth-get-tokens.md`), so long stdio sessions need a fresh token. Mint it with the `https://ads.microsoft.com/msads.manage` scope.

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

# Run tests
pnpm run test
```

## Environment Variables

### Server Configuration

- `MSADS_MCP_PORT`: Server port (default: 3013)
- `MSADS_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `msads-bearer` (default), `jwt`, `oauth`, or `none` (see [HTTP transport security](../../docs/architecture/http-transport-security.md) for `oauth`)
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`

### HTTP Mode Headers

In `msads-bearer` mode each request carries `Authorization: Bearer <access token>`, `X-MSAds-Developer-Token`, `X-MSAds-Customer-Id` and `X-MSAds-Account-Id`. A missing customer-ID or developer-token header is answered with HTTP 400; a missing or invalid access token with 401. Without `X-MSAds-Account-Id` the session opens account-unbound: only `msads_list_accounts` and `msads_search_tools` run, and every other tool is refused with `account_not_selected` until a new session names an account.

### Stdio Mode Credentials

When running in stdio transport mode (e.g., Claude Desktop), set these environment variables instead of passing HTTP headers:

- `MSADS_ACCESS_TOKEN`: Microsoft Ads OAuth2 access token
- `MSADS_DEVELOPER_TOKEN`: Per-app developer token (from Microsoft Advertising Developer Portal)
- `MSADS_CUSTOMER_ID`: Manager account (customer) ID
- `MSADS_ACCOUNT_ID`: Ad account (customer account) ID

### Advanced Configuration

- `MSADS_CAMPAIGN_API_BASE_URL`: Campaign Management API base URL (default: `https://campaign.api.bingads.microsoft.com/CampaignManagement/v13`)
- `MSADS_REPORTING_API_BASE_URL`: Reporting API base URL (default: `https://reporting.api.bingads.microsoft.com/Reporting/v13`)
- `MSADS_CUSTOMER_API_BASE_URL`: Customer Management API base URL (default: `https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13`)
- `MSADS_RATE_LIMIT_PER_MINUTE`: Rate limit per minute (default: 10)
- `MSADS_REPORT_POLL_INTERVAL_MS`: Report poll interval in ms (default: 3000)
- `MSADS_REPORT_MAX_POLL_ATTEMPTS`: Max report poll attempts (default: 30)

## Architecture

### Key Components

- **`MsAdsHttpClient`** (`src/services/msads/msads-http-client.ts`) — HTTP client for Microsoft Advertising API v13 JSON endpoints with retry on 429/5xx, timeout handling, and OpenTelemetry tracing
- **`MsAdsService`** (`src/services/msads/msads-service.ts`) — Generic entity CRUD wrapping `MsAdsHttpClient`; routes operations to collection and query endpoints via entity mapping
- **`MsAdsReportingService`** (`src/services/msads/msads-reporting-service.ts`) — Async reporting flow: `/GenerateReport/Submit`, `/GenerateReport/Poll`, then download the CSV/TSV
- **`MsAdsBearerAuthStrategy`** (`src/auth/msads-auth-strategy.ts`) — Extracts the OAuth2 token and the three `X-MSAds-*` headers; validates via the Customer Management API
- **`MsAdsAccessTokenAdapter`** (`src/auth/msads-auth-adapter.ts`) — Holds the OAuth2 token plus developer token and account identifiers; validates via Customer Management `User/Query`
- **`SessionServiceStore`** — Per-session service instances keyed by session ID (created on connect, cleaned up on close/timeout)

### Key Gotchas

- **Verb per operation** — adds and queries use POST (queries go to `/QueryBy*` endpoints), updates use PUT, and deletes use DELETE on the collection endpoint.
- **4 auth headers required per upstream request** — Every JSON API call carries `Authorization: Bearer <token>`, `DeveloperToken`, `CustomerId`, and `CustomerAccountId` (`CustomerAccountId` is left out in an account-unbound session, where only account listing runs).
- **Deletes are permanent** — Microsoft Advertising has no undelete. `msads_delete_entity`, and setting `Status: "Deleted"` through `msads_update_entity` or `msads_bulk_update_entities`, cannot be reversed; use `Paused` to stop delivery reversibly.
- **Collection + query routing** — Mutations use collection endpoints such as `/Campaigns`, while reads use query endpoints such as `/Campaigns/QueryByAccountId` and `/Campaigns/QueryByIds`.
- **Batch limits vary by entity type** — Ads have a limit of 50 per batch, while keywords and ad groups allow up to 1000.

### Transport

- **Streamable HTTP**: MCP protocol via Hono + the MCP SDK's web-standard transport
- **Health check**: `/health` endpoint

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/microsoft-ads?utm_source=github&utm_medium=package-readme&utm_campaign=msads-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Microsoft%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=msads-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
