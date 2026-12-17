# @cesteral/sa360-mcp

**Search Ads 360 MCP Server** — Cross-engine unified reporting and offline conversion upload via SA360 Reporting API v0 and legacy v2 API.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](../../LICENSE.md)

---

## Overview

SA360 (Search Ads 360) sits above Google Ads, Microsoft Ads, Yahoo Japan, and
Baidu, providing cross-engine unified reporting and automated bidding. This MCP
server exposes SA360 reporting, conversion upload, audit, and query workflows in 18 tools:

- **9 read-only Reporting API v0 tools** for cross-engine queries, entity browsing, insights, field and column discovery, and custom columns
- **3 async reporting tools** for the submit → poll → download report workflow via the v2 API
- **2 write tools** for offline conversion upload and modification via the legacy v2 API
- **1 validation tool** for pre-flight conversion payload checks
- **1 audit tool** for entity change history, which refuses on v0 (the Reporting API v0 has no `change_event` resource) and points at `last_modified_time` queries
- **1 pacing calculator** (client-side, no API call)
- **1 discovery tool** (`sa360_search_tools`)

The pinned SA360 Reporting API **v0 is read-only for campaign entities** — it has no mutate operations for campaigns, ad groups, or ads (Google's discovery directory now marks `searchads360` v23, which does have mutates, as the preferred version; this server does not use it). Write capabilities are limited to offline conversion management and async reporting.

### APIs Used

| API                           | Base URL                                          | Capabilities                                      |
| ----------------------------- | ------------------------------------------------- | ------------------------------------------------- |
| SA360 Reporting API v0        | `https://searchads360.googleapis.com/v0`          | Read-only queries (SQL-like, mirrors GAQL syntax) |
| SA360 v2 (DoubleClick Search) | `https://www.googleapis.com/doubleclicksearch/v2` | Conversion insert/update, async reporting         |

---

## Quick Start

### Prerequisites

- Node.js >= 26
- pnpm >= 10
- Google OAuth2 credentials with `https://www.googleapis.com/auth/doubleclicksearch` scope

### 1. Install & Build

```bash
# From repository root
pnpm install
pnpm run build
```

### 2. Configure Environment

```bash
cp packages/sa360-mcp/.env.example packages/sa360-mcp/.env
```

Edit `.env` with your credentials:

```env
SA360_MCP_PORT=3010
MCP_AUTH_MODE=sa360-headers

# For stdio mode (Claude Desktop, MCP Inspector)
SA360_CLIENT_ID=your-client-id
SA360_CLIENT_SECRET=your-client-secret
SA360_REFRESH_TOKEN=your-refresh-token
# SA360_LOGIN_CUSTOMER_ID=your-mcc-customer-id  # Optional, for manager accounts
```

### 3. Run Locally

```bash
# HTTP mode (port 3010)
./scripts/dev-server.sh sa360-mcp

# Or directly
cd packages/sa360-mcp && pnpm run dev:http
```

### 4. Verify

```bash
# Health check
curl http://localhost:3010/health

# List tools
curl -X POST http://localhost:3010/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

---

## Authentication

SA360 uses OAuth2 refresh token authentication. No developer token is required.

### HTTP Mode (sa360-headers)

Pass credentials via HTTP headers on each request:

| Header                      | Required | Description                         |
| --------------------------- | -------- | ----------------------------------- |
| `X-SA360-Client-Id`         | Yes      | OAuth2 client ID                    |
| `X-SA360-Client-Secret`     | Yes      | OAuth2 client secret                |
| `X-SA360-Refresh-Token`     | Yes      | OAuth2 refresh token                |
| `X-SA360-Login-Customer-Id` | No       | Manager account ID (for MCC access) |

### Stdio Mode

Set environment variables for stdio transport (Claude Desktop, MCP Inspector):

```env
SA360_CLIENT_ID=your-client-id
SA360_CLIENT_SECRET=your-client-secret
SA360_REFRESH_TOKEN=your-refresh-token
SA360_LOGIN_CUSTOMER_ID=your-mcc-customer-id  # Optional
```

### JWT and OAuth Modes

`MCP_AUTH_MODE=jwt` verifies HS256 shared-secret tokens (`MCP_AUTH_SECRET_KEY`) for service-to-service use; `MCP_AUTH_MODE=oauth` verifies access tokens from an external OAuth authorization server (JWKS). In both, the server uses the stdio-style `SA360_*` environment credentials for the platform.

```env
MCP_AUTH_MODE=jwt
MCP_AUTH_SECRET_KEY=your-jwt-secret
```

### Getting OAuth2 Credentials

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/)
2. Enable the **Search Ads 360 API** and **DoubleClick Search API**
3. Create OAuth2 credentials (Desktop application type)
4. Generate a refresh token with scope `https://www.googleapis.com/auth/doubleclicksearch`

---

## Tools Reference

### Reporting API v0 Tools (Read-Only)

#### `sa360_gaql_search`

Execute raw SA360 query language queries against any SA360 resource. Same syntax as GAQL (Google Ads Query Language).

| Parameter    | Type     | Required | Description                                                                                                |
| ------------ | -------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `customerId` | string   | Yes      | SA360 customer ID (no dashes)                                                                              |
| `query`      | string   | Yes      | SA360 query (SELECT ... FROM ... WHERE ...)                                                                |
| `pageToken`  | string   | No       | Cursor for the next upstream page (different from `offset` which slices the in-memory buffer)              |
| `mode`       | enum     | No       | `"summary"` (default) returns headers + counts + 10-row preview; `"rows"` returns one bounded page of rows |
| `columns`    | string[] | No       | Project returned rows to selected columns                                                                  |
| `offset`     | number   | No       | Zero-based row offset for pagination (default: 0)                                                          |
| `maxRows`    | number   | No       | Page size before the 200-row hard cap (default: 10 for summary, 50 for rows)                               |

```json
{
  "customerId": "1234567890",
  "query": "SELECT campaign.id, campaign.name, campaign.engine_id, metrics.impressions, metrics.clicks, metrics.cost_micros FROM campaign WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.impressions DESC LIMIT 50"
}
```

#### `sa360_list_accounts`

List all SA360 customer accounts accessible to the authenticated user.

No parameters required.

#### `sa360_list_entities`

List SA360 entities with optional query filters and pagination.

| Parameter    | Type   | Required | Description                             |
| ------------ | ------ | -------- | --------------------------------------- |
| `entityType` | enum   | Yes      | Entity type (see supported types below) |
| `customerId` | string | Yes      | SA360 customer ID                       |
| `filters`    | object | No       | Field:value filter conditions           |
| `pageSize`   | number | No       | Results per page (default 100)          |
| `pageToken`  | string | No       | Pagination token                        |
| `orderBy`    | string | No       | ORDER BY clause                         |

**Supported entity types:** `customer`, `campaign`, `adGroup`, `adGroupAd`, `adGroupCriterion`, `campaignCriterion`, `biddingStrategy`, `conversionAction`

#### `sa360_get_entity`

Get a single entity by type and ID.

| Parameter    | Type   | Required | Description           |
| ------------ | ------ | -------- | --------------------- |
| `entityType` | enum   | Yes      | Entity type           |
| `customerId` | string | Yes      | SA360 customer ID     |
| `entityId`   | string | Yes      | Entity ID to retrieve |

#### `sa360_get_insights`

Performance metrics with preset or custom date ranges. Convenience wrapper that builds queries from simple parameters.

| Parameter                | Type     | Required | Description                                                                                                |
| ------------------------ | -------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `customerId`             | string   | Yes      | SA360 customer ID                                                                                          |
| `entityType`             | enum     | Yes      | customer, campaign, adGroup, adGroupAd, adGroupCriterion, or campaignCriterion                             |
| `entityId`               | string   | No       | Filter to specific entity                                                                                  |
| `dateRange`              | enum     | No\*     | TODAY, YESTERDAY, LAST_7_DAYS, LAST_30_DAYS, THIS_MONTH, LAST_MONTH, LAST_90_DAYS                          |
| `startDate`              | string   | No\*     | Custom start date (YYYY-MM-DD)                                                                             |
| `endDate`                | string   | No\*     | Custom end date (YYYY-MM-DD)                                                                               |
| `metrics`                | string[] | No       | Custom metrics (defaults: impressions, clicks, cost_micros, conversions, ctr, average_cpc)                 |
| `includeComputedMetrics` | boolean  | No       | Add derived CPA, ROAS, CPM (default false)                                                                 |
| `pageToken`              | string   | No       | Page token from a previous response                                                                        |
| `mode`                   | enum     | No       | `"summary"` (default) returns headers + counts + 10-row preview; `"rows"` returns one bounded page of rows |
| `columns`                | string[] | No       | Project returned rows to selected columns                                                                  |
| `offset`                 | number   | No       | Zero-based row offset for pagination (default: 0)                                                          |
| `maxRows`                | number   | No       | Page size before the 200-row hard cap (default: 10 for summary, 50 for rows)                               |

\*Provide either `dateRange` OR both `startDate` + `endDate`.

#### `sa360_get_insights_breakdowns`

Performance metrics with dimensional breakdowns (device, date, network, etc.).

| Parameter                | Type     | Required | Description                                                                                                |
| ------------------------ | -------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `customerId`             | string   | Yes      | SA360 customer ID                                                                                          |
| `entityType`             | enum     | Yes      | customer, campaign, adGroup, adGroupAd, adGroupCriterion, or campaignCriterion                             |
| `entityId`               | string   | No       | Filter to specific entity                                                                                  |
| `dateRange`              | enum     | No\*     | Date range preset                                                                                          |
| `startDate`              | string   | No\*     | Custom start date (YYYY-MM-DD)                                                                             |
| `endDate`                | string   | No\*     | Custom end date (YYYY-MM-DD)                                                                               |
| `breakdowns`             | string[] | Yes      | Segment dimensions (e.g., `segments.date`, `segments.device`)                                              |
| `metrics`                | string[] | No       | Custom metrics                                                                                             |
| `includeComputedMetrics` | boolean  | No       | Add derived CPA, ROAS, CPM (default false)                                                                 |
| `pageToken`              | string   | No       | Page token from a previous response                                                                        |
| `mode`                   | enum     | No       | `"summary"` (default) returns headers + counts + 10-row preview; `"rows"` returns one bounded page of rows |
| `columns`                | string[] | No       | Project returned rows to selected columns                                                                  |
| `offset`                 | number   | No       | Zero-based row offset for pagination (default: 0)                                                          |
| `maxRows`                | number   | No       | Page size before the 200-row hard cap (default: 10 for summary, 50 for rows)                               |

\*Provide either `dateRange` OR both `startDate` + `endDate`.

**Supported breakdowns:** `segments.date`, `segments.device`, `segments.ad_network_type`, `segments.conversion_action`, `segments.day_of_week`, `segments.month`, `segments.quarter`, `segments.week`, `segments.year`

#### `sa360_list_custom_columns`

List custom columns defined for an SA360 customer account.

| Parameter    | Type   | Required | Description       |
| ------------ | ------ | -------- | ----------------- |
| `customerId` | string | Yes      | SA360 customer ID |

#### `sa360_search_fields`

Discover available fields, resources, and metrics in the SA360 API schema.

| Parameter   | Type   | Required | Description                          |
| ----------- | ------ | -------- | ------------------------------------ |
| `query`     | string | Yes      | Field discovery query                |
| `pageSize`  | number | No       | Max results per page (default 100)   |
| `pageToken` | string | No       | `nextPageToken` from a previous call |

Returns `fields`, `totalResultsCount` (matches ignoring `LIMIT`) and, when more pages exist, `nextPageToken`.

```json
{
  "query": "SELECT name, category, data_type, selectable, filterable, sortable FROM searchAds360Fields WHERE name LIKE 'campaign.%'"
}
```

#### `sa360_list_report_columns`

List the Reporting API fields for a resource (`campaign`, `ad_group`, `ad_group_ad`, …), live from the fields service or from the bundled catalog.

| Parameter         | Type    | Required | Description                                                     |
| ----------------- | ------- | -------- | --------------------------------------------------------------- |
| `resource`        | string  | No       | Resource name                                                   |
| `includeMetrics`  | boolean | No       | Include metric fields (default true)                            |
| `includeSegments` | boolean | No       | Include segment fields (default true)                           |
| `preferLive`      | boolean | No       | Query the live fields service before the catalog (default true) |

#### `sa360_get_change_history`

**Unavailable on Reporting API v0.** Change history lives in the `change_event` resource, which v0 does not expose (its `SearchAds360Row` has no `change_event`/`change_status`). The tool stays registered but always returns an `InvalidRequest` error without calling the API. To find recently modified entities, query `<resource>.last_modified_time` (on `campaign`, `ad_group`, `ad_group_ad`, `ad_group_criterion`, `campaign_criterion`) with `sa360_gaql_search` — it tells you when an entity last changed, not what changed.

### Async Reporting Tools (v2 API)

#### `sa360_submit_report`

Submit an asynchronous report request. Returns a report ID for polling.

| Parameter                | Type    | Required | Description                                      |
| ------------------------ | ------- | -------- | ------------------------------------------------ |
| `agencyId`               | string  | Yes      | SA360 agency ID                                  |
| `advertiserId`           | string  | No       | SA360 advertiser ID                              |
| `reportType`             | enum    | Yes      | campaign, adGroup, keyword, ad, advertiser, etc. |
| `columns`                | array   | Yes      | Columns to include (min 1)                       |
| `startDate`              | string  | Yes      | Report start date (YYYY-MM-DD)                   |
| `endDate`                | string  | Yes      | Report end date (YYYY-MM-DD)                     |
| `filters`                | array   | No       | Filter conditions                                |
| `includeRemovedEntities` | boolean | No       | Include deleted entities                         |
| `statisticsCurrency`     | string  | No       | Currency for monetary metrics (default `agency`) |

#### `sa360_check_report_status`

Poll a submitted report until ready.

| Parameter  | Type   | Required | Description                  |
| ---------- | ------ | -------- | ---------------------------- |
| `reportId` | string | Yes      | Report ID from submit_report |

#### `sa360_download_report`

Download a completed report file as parsed CSV.

| Parameter     | Type     | Required | Description                                                                                                |
| ------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `downloadUrl` | string   | Yes      | File URL from check_report_status                                                                          |
| `mode`        | enum     | No       | `"summary"` (default) returns headers + counts + 10-row preview; `"rows"` returns one bounded page of rows |
| `columns`     | string[] | No       | Project returned rows to selected columns                                                                  |
| `offset`      | number   | No       | Zero-based row offset for pagination (default: 0)                                                          |
| `maxRows`     | number   | No       | Page size before the 200-row hard cap (default: 10 for summary, 50 for rows)                               |

### Conversion API v2 Tools (Write)

> **Through Cesteral's hosted governance layer**, a conversion upload is checked, needs a person's approval with a passkey, and is deduplicated per advertiser, but it is **not sent**: live conversion uploads stay refused there until a sandbox demonstration. Self-hosted, these tools behave as documented below.

#### `sa360_insert_conversions`

Insert offline conversions via the legacy v2 API.

| Parameter      | Type    | Required | Description                                       |
| -------------- | ------- | -------- | ------------------------------------------------- |
| `agencyId`     | string  | Yes      | SA360 agency ID                                   |
| `advertiserId` | string  | Yes      | SA360 advertiser ID                               |
| `customerId`   | string  | No       | Client account customer ID (new SA360 experience) |
| `conversions`  | array   | Yes      | Conversion rows (max 200)                         |
| `dry_run`      | boolean | No       | Validate and preview without sending              |

Each conversion row (every key is a field of the v2 `Conversion` resource; there is no `gclid` or `floodlightActivityId` field in v2):

| Field                 | Type   | Required | Description                                                                                                        |
| --------------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `clickId`             | string | Yes\*    | DS click ID for the conversion                                                                                     |
| `conversionId`        | string | Yes      | Advertiser-chosen ID; unique within the request, and (`conversionId`, `conversionTimestamp`) unique per advertiser |
| `conversionTimestamp` | string | Yes      | Epoch milliseconds                                                                                                 |
| `revenueMicros`       | string | No       | Revenue (1,000,000 = 1 currency unit)                                                                              |
| `currencyCode`        | string | No       | ISO 4217 currency code                                                                                             |
| `segmentationType`    | string | Yes      | Segment type (default: FLOODLIGHT)                                                                                 |
| `segmentationId`      | string | Yes\*\*  | Numeric segmentation identifier, e.g. Floodlight activity ID                                                       |
| `segmentationName`    | string | Yes\*\*  | Friendly segmentation identifier, e.g. Floodlight activity name                                                    |
| `type`                | string | No       | ACTION or TRANSACTION                                                                                              |

\* Required by the client-side validator. \*\* One of `segmentationId` / `segmentationName` is required.

#### `sa360_update_conversions`

Update existing conversions via the legacy v2 API.

Same parameters as `sa360_insert_conversions`. Each row identifies the conversion by the `conversionId` you assigned at insert time (SA360 does not generate it) plus the original `conversionTimestamp`. Set `state: "REMOVED"` to delete a conversion.

### Validation

#### `sa360_validate_conversion`

Validate a conversion payload before uploading (no API call). Takes the same rows plus `mode` (`insert` or `update`).

### Other Tools

| Tool                      | Description                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| `sa360_get_pacing_status` | Client-side pacing from budget, spend and flight dates you supply (`customerId`, campaign ID) |
| `sa360_search_tools`      | Search this server's tools                                                                    |

---

## MCP Resources and Prompts

| Resource URI                                                          | Contents                            |
| --------------------------------------------------------------------- | ----------------------------------- |
| `entity-hierarchy://sa360`                                            | Entity relationships                |
| `entity-schema://sa360/all`, `entity-schema://sa360/{entityType}`     | Entity field schemas                |
| `entity-examples://sa360/all`, `entity-examples://sa360/{entityType}` | Example queries and payloads        |
| `query-reference://sa360`                                             | Query language reference            |
| `conversion-reference://sa360`                                        | Offline conversion fields and rules |
| `insights-reference://sa360`                                          | Metrics, segments and date ranges   |
| `tool-examples://sa360/all`                                           | Example arguments for every tool    |
| `server-capabilities://sa360`                                         | What this server supports           |

Prompts: `sa360_tool_schema_exploration`, `sa360_query_language_workflow`, `sa360_troubleshoot_entity`, `sa360_cross_engine_reporting_workflow`, `sa360_conversion_upload_workflow`, plus the fleet-wide `cross_platform_performance_comparison` and `cross_platform_campaign_setup`.

---

## Key Gotchas

| Issue                            | Details                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **v0 is read-only for entities** | No create/update/delete for campaigns, ad groups, or ads. Only conversions and reports are writable.                                             |
| **cost_micros convention**       | All monetary values are in micros (1,000,000 = 1 currency unit). Divide by 1M for display.                                                       |
| **Dual API**                     | Reporting API v0 for reads, legacy v2 API for conversions and async reports. Both take the same Bearer token; only v0 sends `login-customer-id`. |
| **login-customer-id**            | Required for MCC (manager) accounts to access sub-accounts. Set via `SA360_LOGIN_CUSTOMER_ID`.                                                   |
| **No developer token**           | SA360 does not require a developer token — just OAuth2 credentials.                                                                              |
| **90-day conversion window**     | Conversions older than 90 days are rejected by the v2 API.                                                                                       |

## Rate Limiting

- Reporting API v0: 10 requests/minute per customer ID by default (`SA360_RATE_LIMIT_PER_MINUTE`)
- Legacy v2 API: its own pool, 10 requests/minute by default (`SA360_V2_RATE_LIMIT_PER_MINUTE`)
- Automatic exponential backoff on 429/5xx responses (max 3 retries)

---

## Entity Types

SA360 supports 8 entity types for read-only access:

| Entity Type         | Query Resource       | ID Field                          | Has Status |
| ------------------- | -------------------- | --------------------------------- | ---------- |
| `customer`          | `customer`           | `customer.id`                     | No         |
| `campaign`          | `campaign`           | `campaign.id`                     | Yes        |
| `adGroup`           | `ad_group`           | `ad_group.id`                     | Yes        |
| `adGroupAd`         | `ad_group_ad`        | `ad_group_ad.ad.id`               | Yes        |
| `adGroupCriterion`  | `ad_group_criterion` | `ad_group_criterion.criterion_id` | Yes        |
| `campaignCriterion` | `campaign_criterion` | `campaign_criterion.criterion_id` | No         |
| `biddingStrategy`   | `bidding_strategy`   | `bidding_strategy.id`             | Yes        |
| `conversionAction`  | `conversion_action`  | `conversion_action.id`            | Yes        |

SA360 entities include an `engine_id` field that maps back to the source engine (Google Ads, Microsoft Ads, etc.), enabling cross-engine correlation.

---

## Example Workflows

### Cross-Engine Performance Analysis

```
User: "Compare campaign performance across all search engines for last month"

AI Agent:
1. sa360_list_accounts → discover accessible accounts
2. sa360_get_insights → campaign performance with LAST_MONTH date range
3. sa360_get_insights_breakdowns → break down by segments.ad_network_type
4. Synthesize cross-engine comparison report
```

### Async Report for Large Datasets

```
User: "Pull keyword-level performance for Q1 across all advertisers"

AI Agent:
1. sa360_submit_report → submit async keyword report with Q1 date range
2. sa360_check_report_status → poll until isReportReady is true
3. sa360_download_report → download and parse CSV results
4. Analyze keyword performance across engines
```

### Offline Conversion Upload

```
User: "Upload these CRM conversions to SA360 for bid optimization"

AI Agent:
1. sa360_list_entities (conversionAction) → find the right floodlight activity
2. sa360_insert_conversions → upload conversion data (clickId + your own conversionId per row)
3. Confirm upload with count and any errors
```

### Field Discovery

```
User: "What metrics are available for SA360 campaign reporting?"

AI Agent:
1. sa360_search_fields → query for metrics.* fields
2. Present available metrics with data types and descriptions
```

---

## Configuration Reference

| Variable                         | Default                                            | Description                                   |
| -------------------------------- | -------------------------------------------------- | --------------------------------------------- |
| `SA360_MCP_PORT`                 | `3010`                                             | HTTP server port                              |
| `SA360_MCP_HOST`                 | `127.0.0.1` (`0.0.0.0` when `NODE_ENV=production`) | HTTP bind address (`MCP_HTTP_HOST` overrides) |
| `MCP_AUTH_MODE`                  | `sa360-headers`                                    | `sa360-headers`, `jwt`, `oauth`, `none`       |
| `MCP_AUTH_SECRET_KEY`            | —                                                  | JWT secret (jwt mode only)                    |
| `SA360_API_BASE_URL`             | `https://searchads360.googleapis.com/v0`           | Reporting API base URL                        |
| `SA360_V2_API_BASE_URL`          | `https://www.googleapis.com/doubleclicksearch/v2`  | Legacy v2 API base URL                        |
| `SA360_RATE_LIMIT_PER_MINUTE`    | `10`                                               | Reporting API v0 rate limit per customer ID   |
| `SA360_V2_RATE_LIMIT_PER_MINUTE` | `10`                                               | Legacy v2 API rate limit                      |
| `SA360_CLIENT_ID`                | —                                                  | OAuth2 client ID (stdio mode)                 |
| `SA360_CLIENT_SECRET`            | —                                                  | OAuth2 client secret (stdio mode)             |
| `SA360_REFRESH_TOKEN`            | —                                                  | OAuth2 refresh token (stdio mode)             |
| `SA360_LOGIN_CUSTOMER_ID`        | —                                                  | Manager account ID (optional)                 |
| `LOG_LEVEL`                      | `info`                                             | Logging level                                 |
| `OTEL_ENABLED`                   | `false`                                            | Enable OpenTelemetry                          |
| `OTEL_SERVICE_NAME`              | `sa360-mcp`                                        | OTEL service name                             |

---

## Architecture

```
packages/sa360-mcp/src/
├── index.ts                          # Entry point (bootstrap)
├── config/                           # Environment config (Zod schema) + report-columns catalog
├── auth/
│   ├── sa360-auth-adapter.ts         # OAuth2 refresh token adapter
│   └── sa360-auth-strategy.ts        # HTTP headers auth strategy
├── generated/                        # Types generated from the Reporting API schema
├── services/
│   ├── session-services.ts           # Per-session service store
│   ├── sa360/                        # Reporting API v0 HTTP client + query/entity/field service
│   └── sa360-v2/                     # Legacy v2 HTTP client, conversion service, async reporting service
├── mcp-server/
│   ├── server.ts                     # MCP server definition
│   ├── tools/definitions/            # One *.tool.ts per tool; index.ts exports allTools
│   ├── tools/utils/                  # Entity mapping, query helpers, computed metrics
│   ├── resources/                    # Reference resources
│   ├── prompts/                      # Workflow prompts
│   └── transports/                   # streamable-http-transport.ts
└── utils/platform.ts                 # Rate limiters
```

### Key Design Decisions

- **Dual HTTP clients**: Separate clients for Reporting API v0 and legacy v2, since they have different base URLs, error formats, and auth requirements
- **No mutate operations**: the pinned Reporting API v0 has none, so the server omits create/update/delete entity tools (v23 has mutates; moving to it is a separate decision)
- **GAQL-compatible query language**: SA360 uses the same query syntax as Google Ads (GAQL), making it familiar for users of gads-mcp
- **Session services pattern**: Per-session `SessionServices` holding both HTTP clients and the query, conversion and reporting services

---

## Development

```bash
# Build
cd packages/sa360-mcp && pnpm run build

# Type check
pnpm run typecheck

# Run tests
pnpm run test

# Dev mode with hot reload
pnpm run dev:http
```

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/search-ads-360?utm_source=github&utm_medium=package-readme&utm_campaign=sa360-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Search%20Ads%20360%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=sa360-mcp)

## License

[Apache License 2.0](../../LICENSE.md)
