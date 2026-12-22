# @cesteral/dbm-mcp

DBM MCP Server - DV360 reporting through the Bid Manager API v2.

## Purpose

Read-only reporting server for Display & Video 360: delivery metrics, performance calculations, time-series data, pacing status and custom Bid Manager queries. It covers the Bid Manager API, plus two Display & Video 360 API reads that list the partners and advertisers a credential can see (Bid Manager cannot list accounts); entity management is in `@cesteral/dv360-mcp`.

Every reporting tool call creates a saved Bid Manager query, runs it, downloads the report and then deletes the query (best-effort). Report data lags real time by hours, and money is in the advertiser currency.

## Features

- **Per-session Google auth** via `GoogleAuthAdapter` with `X-Cesteral-Google-*` request headers (`X-Cesteral-Google-Auth-Type`, `X-Cesteral-Google-Credentials`, or `X-Cesteral-Google-Client-Id` / `X-Cesteral-Google-Client-Secret` / `X-Cesteral-Google-Refresh-Token`)
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class
- **Structured logging** via Pino
- **Read-only reporting** -- no entity mutation; the saved query each call creates is deleted afterwards (best-effort)
- **Account discovery** -- `dbm_list_partners` and `dbm_list_advertisers` read the DV360 API, which needs the `https://www.googleapis.com/auth/display-video` OAuth scope besides Bid Manager's

## MCP Tools

### `dbm_list_partners` and `dbm_list_advertisers`

List the DV360 partners the credential can access (`pageSize`, `pageToken`), then the advertisers under one (`partnerId`, `pageSize`, `pageToken`). Each row has its id, `displayName`, `entityStatus` and `currencyCode`; an advertiser's `advertiserId` is what the reporting tools take, and its `currencyCode` is the currency of its advertiser-currency cost metrics. Both read the DV360 API v4 (`partners.list`, `advertisers.list`). A refresh token issued for Bid Manager alone still runs every reporting tool, but these two then refuse with HTTP 403 and a hint to re-authorize with the `display-video` scope too.

### 1. `dbm_get_campaign_delivery`

Fetch delivery metrics (impressions, clicks, spend, conversions, revenue) for a campaign within a date range.

**Parameters:**

- `advertiserId` (string): DV360 Advertiser ID
- `campaignId` (string): Campaign ID
- `startDate` (string): Start date (YYYY-MM-DD)
- `endDate` (string): End date (YYYY-MM-DD), not before `startDate`

### 2. `dbm_get_performance_metrics`

Calculate performance KPIs (CPM, CTR, CPC, CPA, ROAS) from delivery data.

**Parameters:**

- `advertiserId` (string): DV360 Advertiser ID
- `campaignId` (string): Campaign ID
- `startDate` (string): Start date (YYYY-MM-DD)
- `endDate` (string): End date (YYYY-MM-DD)

### 3. `dbm_get_historical_metrics`

Fetch time-series historical metrics for trend analysis.

**Parameters:**

- `advertiserId` (string): DV360 Advertiser ID
- `campaignId` (string): Campaign ID
- `startDate` (string): Start date (YYYY-MM-DD)
- `endDate` (string): End date (YYYY-MM-DD)
- `granularity` (string, optional): `daily`, `weekly` or `monthly` (default: `daily`)

Each point's `date` is the start of its period in ISO 8601: `YYYY-MM-DD` for a day or a week (Bid Manager's week start, which can fall before `startDate`), `YYYY-MM` for a month.

### 4. `dbm_get_pacing_status`

Pacing status for a campaign (actual vs expected delivery) from Bid Manager report data.

**Parameters:**

- `advertiserId` (string): DV360 Advertiser ID
- `campaignId` (string): Campaign ID
- `budgetTotal` (number): Total campaign budget in advertiser currency
- `flightStartDate` / `flightEndDate` (string): Flight dates (YYYY-MM-DD); a flight that has not started is refused
- `currency` (string, optional): ISO 4217 code of the advertiser currency, printed with amounts. No default: when omitted the result's currency is `XXX` (unknown) and amounts print without a code

### 5. `dbm_run_custom_query`

Compose and execute a custom Bid Manager report with specified metrics, group-bys and filters.

**Parameters:**

- `reportType` (string, default `STANDARD`): Report type (see `report-types://dbm`)
- `groupBys` (string[]): `FILTER_*` dimensions to group by
- `metrics` (string[]): `METRIC_*` metrics to include
- `filters` (object[], optional): `{ type, value }` filter conditions (e.g. `FILTER_ADVERTISER`)
- `dateRange` (object): `{ preset }` (e.g. `LAST_7_DAYS`) or `{ startDate, endDate }`
- `strictValidation` (boolean, default `true`): reject report types, filters and metrics missing from the bundled catalogue
- `mode`, `columns`, `offset`, `maxRows` (optional): Bounded report-view params — `mode` is `"summary"` (default — headers + counts + 10-row preview) or `"rows"` (paginated rows page); `columns` projects to selected columns; `offset` paginates; `maxRows` caps page size (default 10/50; hard cap 200).
- `aggregateBy`, `aggregateMetrics` (optional): group rows by report columns; metric columns are summed unless `aggregateMetrics` says otherwise, and a dimension column not in `aggregateBy` is left out unless `aggregateMetrics` names it (e.g. `count`). A currency column (`Advertiser Currency`, `Partner Currency`) is always grouped by, so costs in different currencies are never summed together. If no `aggregateBy` entry names a report column, rows are returned unaggregated with every column.

A metric in advertiser currency (`METRIC_*_ADVERTISER`) needs `FILTER_ADVERTISER_CURRENCY` in `groupBys`, and one in partner currency (`METRIC_*_PARTNER`) needs `FILTER_PARTNER_CURRENCY`; Bid Manager rejects the query otherwise. Rows are the report's data rows only: Bid Manager's totals row and metadata footer are not returned.

The call waits at most `REPORT_SYNC_MAX_WALL_TIME_MS` (default 240 s) for the report.

### 6. `dbm_search_tools`

Search this server's tools by keyword (`query`).

## MCP Resources

| URI                                                                | Contents                                    |
| ------------------------------------------------------------------ | ------------------------------------------- |
| `metric-types://dbm/all`, `metric-types://dbm/category/{category}` | Metric types, all or by category            |
| `filter-types://dbm/all`, `filter-types://dbm/category/{category}` | Filter (group-by) types, all or by category |
| `report-types://dbm`                                               | Report types and date-range presets         |
| `compatibility-rules://dbm`                                        | Which filters and metrics combine           |
| `query-examples://dbm`                                             | Worked custom queries                       |
| `tool-examples://dbm/all`                                          | Example arguments for every tool            |
| `server-capabilities://dbm`                                        | What this server supports                   |

Prefer the category templates to the full catalogs: they keep the context small. Tools with an `outputSchema` return the full typed payload in `structuredContent`; the text output is a summary.

## MCP Prompts

`dbm_custom_query_workflow`, `dbm_troubleshoot_report`, `dbm_tool_schema_exploration_workflow`, `dbm_pacing_performance_analysis_workflow`, plus the fleet-wide `cross_platform_performance_comparison` and `cross_platform_campaign_setup`.

## Authentication Modes

| Mode                       | Header                        | Description                                       |
| -------------------------- | ----------------------------- | ------------------------------------------------- |
| `google-headers` (default) | `X-Cesteral-Google-*`         | Google OAuth2 credentials via request headers     |
| `jwt`                      | `Authorization: Bearer <JWT>` | HS256 shared-secret JWT (`MCP_AUTH_SECRET_KEY`)   |
| `oauth`                    | `Authorization: Bearer <JWT>` | Access token from an external OAuth server (JWKS) |
| `none`                     | —                             | No authentication (development only)              |

Set via `MCP_AUTH_MODE` environment variable. The `google-headers` headers are listed under Features above. In stdio mode the server reads a service account from `SERVICE_ACCOUNT_FILE` (path) or `SERVICE_ACCOUNT_JSON` (base64). To run as your own Google user instead, set `DBM_CLIENT_ID`, `DBM_CLIENT_SECRET` and `DBM_REFRESH_TOKEN` (all three, and no service account); see [OAUTH_USER_SETUP.md](./docs/OAUTH_USER_SETUP.md).

The server asks Google for two scopes: `https://www.googleapis.com/auth/doubleclickbidmanager` for reports and `https://www.googleapis.com/auth/display-video` for the two listing tools. A service account gets both from its key. A refresh token carries the scopes it was granted, so mint it for both.

## Architecture

### Key Components

- **`BidManagerService`** - Core service for Bid Manager API v2: query creation, execution, polling, and CSV report parsing
- **`BidManagerClient`** - googleapis-based client for the Bid Manager API v2
- **`DisplayVideoService`** - DV360 API v4 `partners.list` and `advertisers.list`, for account discovery only
- **`auth-bridge.ts`** - Adapts shared `GoogleAuthAdapter` to the googleapis `OAuth2Client` shape
- **`SessionServiceStore`** - Per-session service instances
- **`report-parser.ts`** - CSV-to-JSON parser for Bid Manager report results

### Transport

- **Streamable HTTP**: MCP protocol via Streamable HTTP transport at `/mcp`
- **Health check**: `/health` endpoint

### Key Gotchas

- Reports are async: create query → run query → poll status → fetch results
- Report results are CSV-formatted; the server parses them into structured JSON
- `advertiserId` is required by every prebuilt reporting tool; `dbm_run_custom_query` filters through `filters`, and the listing tools and `dbm_search_tools` take none
- Rate limits apply per Google Cloud project, not per advertiser
- Read-only server — no entity mutation; use `dv360-mcp` for write operations

More detail is in [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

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

# Lint
pnpm run lint
```

## Environment Variables

See the root `.env.example` and [ENV-VARIABLES-GUIDE.md](../../docs/guides/ENV-VARIABLES-GUIDE.md) for the shared variables (`MCP_AUTH_MODE`, `MCP_AUTH_SECRET_KEY`, `LOG_LEVEL`, `OTEL_*`, …). Specific to this server:

- `DBM_MCP_PORT`: Server port (default: 3001)
- `DBM_MCP_HOST`: Server host (default: `127.0.0.1`, or `0.0.0.0` when `NODE_ENV=production`; `MCP_HTTP_HOST` overrides)
- `SERVICE_ACCOUNT_FILE` / `SERVICE_ACCOUNT_JSON`: Service account for stdio mode (file path, or base64 JSON)
- `DBM_CLIENT_ID` / `DBM_CLIENT_SECRET` / `DBM_REFRESH_TOKEN`: OAuth2 user refresh token for stdio mode, instead of a service account (all three, or none)
- `DBM_RATE_LIMIT_PER_MINUTE`: Bid Manager calls per minute, per process (default: 10)
- `REPORT_POLL_MAX_RETRIES` (30), `REPORT_POLL_INITIAL_DELAY_MS` (5000), `REPORT_POLL_MAX_DELAY_MS` (30000), `REPORT_QUERY_RETRIES` (5), `REPORT_RETRY_COOLDOWN_MS` (60000): report polling and retry
- `REPORT_SYNC_MAX_WALL_TIME_MS`: Longest a `dbm_run_custom_query` call waits for its report (default: 240000)
- `GCP_PROJECT_ID`: Google Cloud project ID (optional)

## Testing with MCP Inspector

```bash
# Start the server
pnpm run dev:http

# In another terminal, use MCP Inspector
npx @modelcontextprotocol/inspector http://localhost:3001/mcp
```

## API Endpoints

- `GET /health` - Health check
- `POST /mcp` - MCP protocol via Streamable HTTP transport

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/bid-manager?utm_source=github&utm_medium=package-readme&utm_campaign=dbm-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Bid%20Manager%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=dbm-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
