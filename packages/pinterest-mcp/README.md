# @cesteral/pinterest-mcp

Pinterest Ads MCP Server - Campaign management and reporting via the Pinterest REST API v5.

## Purpose

Management and reporting server for Pinterest Ads (REST API v5). Designed
for AI agents to manage Pinterest ad accounts through the Model Context
Protocol with per-session credentials.

Request and response shapes follow Pinterest's published OpenAPI description
(v5.28.0, vendored as `src/generated/types.ts`). Every governed tool is at
`declared` verification (see [release attestation](../../docs/architecture/release-attestation.md)).

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and Pinterest Ads API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=pinterest-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Pinterest%20Ads%20MCP)

## Features

- **Per-session auth** via `PinterestBearerAuthStrategy`: a Bearer access token, or app credentials plus a refresh token (`X-Pinterest-App-Id` / `X-Pinterest-App-Secret` / `X-Pinterest-Refresh-Token`), with `X-Pinterest-Advertiser-Id` naming the ad account. Without that header the session opens account-unbound: only `pinterest_list_ad_accounts` and `pinterest_search_tools` run, and every other tool is refused with `account_not_selected` until a new session names an account
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via the shared `RateLimiter` (default 10/min per process; writes draw more than reads). Buckets are per Pinterest user (the token's `/v5/user_account` id): one for the ad account's calls (Pins and media included), one for reporting and one for the rest, so one tenant's traffic never queues another's
- **Structured logging** via Pino
- The ad account is part of every ad-account URL path (`/v5/ad_accounts/{ad_account_id}/…`); nothing is injected into request bodies
- **MCP Resources** for entity schemas, examples, hierarchy and reporting reference
- **MCP Prompts** for campaign setup, reporting, targeting, bulk operations, updates, duplication, creative upload and troubleshooting

## MCP Tools

24 tools: 23 Pinterest tools plus the generated `pinterest_search_tools` discovery tool. Write tools accept an optional `dry_run` (default `false`). Money is integer **micro-currency** (1,000,000 = 1.00 of the account currency) except where a tool says otherwise; times are Unix seconds; `targeting_spec` keys are UPPERCASE.

### Core CRUD

| Tool                         | Description                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `pinterest_list_entities`    | List campaigns, ad groups, ads or creatives (Pins); `bookmark` pagination, `pageSize` ≤ 250  |
| `pinterest_get_entity`       | Get one entity by ID (GET-by-id endpoints)                                                   |
| `pinterest_create_entity`    | Create an entity (campaigns, ad groups and ads are batch POSTs with per-item `exceptions`)   |
| `pinterest_update_entity`    | Update an entity (batch PATCH)                                                               |
| `pinterest_delete_entity`    | Up to 20 IDs. Campaigns, ad groups and ads are **archived** (v5 has no DELETE); Pins deleted |
| `pinterest_list_ad_accounts` | List the ad accounts the token can see                                                       |

### Reporting

| Tool                              | Description                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `pinterest_get_report`            | Submit an async report, poll and download it (blocking)                          |
| `pinterest_get_report_breakdowns` | As above, with up to 5 `targeting_types` breakdowns (level `*_TARGETING`)        |
| `pinterest_submit_report`         | Submit an async report (`level`, `columns`, `granularity`, `report_format: CSV`) |
| `pinterest_check_report_status`   | Check a report token's status                                                    |
| `pinterest_download_report`       | Download and parse a finished report                                             |

A report covers at most 186 days (3 days at `HOUR` granularity); longer ranges are refused before anything is submitted.

### Bulk operations and bids

| Tool                             | Description                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pinterest_bulk_create_entities` | Create up to 50 entities                                                                        |
| `pinterest_bulk_update_entities` | Update up to 50 entities                                                                        |
| `pinterest_bulk_update_status`   | Set `ACTIVE`, `PAUSED` or `ARCHIVED` on up to 20 campaigns, ad groups or ads (one PATCH per id) |
| `pinterest_adjust_bids`          | Set up to 50 ad-group bids; input in currency units, written as `bid_in_micro_currency`         |

### Targeting, previews and media

| Tool                              | Description                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `pinterest_search_targeting`      | Search targeting values                                                       |
| `pinterest_get_targeting_options` | `GET /v5/resources/targeting/{targeting_type}`                                |
| `pinterest_get_delivery_estimate` | Audience sizing for a targeting spec                                          |
| `pinterest_get_ad_preview`        | `POST /v5/ad_accounts/{id}/ad_previews` (needs `ads:write`)                   |
| `pinterest_duplicate_entity`      | Copy a campaign (read + create; always created `PAUSED`; children not copied) |
| `pinterest_upload_video`          | Register via `POST /v5/media`, upload to S3, poll `Media.status`              |

### Client-side helpers

| Tool                          | Description                                               |
| ----------------------------- | --------------------------------------------------------- |
| `pinterest_validate_entity`   | Validate a payload against the v5 required fields         |
| `pinterest_get_pacing_status` | Pacing calculator (no API call)                           |
| `pinterest_search_tools`      | Rank this server's tools against a natural-language query |

Pinterest's `/v5/media` endpoint accepts only `media_type: "video"`, so there is no image upload tool: image Pins reference an image URL directly.

## Supported Entity Types

| Entity Type | API Object | Notes                                                        |
| ----------- | ---------- | ------------------------------------------------------------ |
| `campaign`  | Campaign   | Required on create: `name`, `objective_type`                 |
| `adGroup`   | Ad Group   | Required on create: `name`, `campaign_id`, `billable_event`  |
| `ad`        | Ad         | Required on create: `ad_group_id`, `creative_type`, `pin_id` |
| `creative`  | Pin        | `POST /v5/pins`; the ad references it by `pin_id`            |

**Entity Hierarchy:** Ad Account > Campaign > Ad Group > Ad (> Pin)

## MCP Resources

| URI                                                                           | Content                                        |
| ----------------------------------------------------------------------------- | ---------------------------------------------- |
| `entity-hierarchy://pinterest`                                                | Ad Account > Campaign > Ad Group > Ad rules    |
| `entity-schema://pinterest/all`, `entity-schema://pinterest/{entityType}`     | Field schemas                                  |
| `entity-examples://pinterest/all`, `entity-examples://pinterest/{entityType}` | Example payloads                               |
| `reporting-reference://pinterest`                                             | Report levels, columns and granularities       |
| `tool-examples://pinterest/all`                                               | Example calls for every tool                   |
| `server-capabilities://pinterest`                                             | Tool groups and capabilities                   |
| `report-csv://pinterest/{id}`                                                 | Full CSV stored by `pinterest_download_report` |

## MCP Prompts

`pinterest_campaign_setup_workflow`, `pinterest_reporting_workflow`, `pinterest_targeting_discovery_workflow`,
`pinterest_entity_update_workflow`, `pinterest_bulk_operations_workflow`, `pinterest_entity_duplication_workflow`,
`pinterest_creative_upload_workflow`, `pinterest_troubleshoot_entity`, `pinterest_tool_schema_exploration`, and the
fleet-wide `cross_platform_campaign_setup` and `cross_platform_performance_comparison`.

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

# Regenerate src/generated/types.ts from Pinterest's OpenAPI description
pnpm run generate
```

## Environment Variables

- `PINTEREST_MCP_PORT`: Server port (default: 3011)
- `PINTEREST_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `pinterest-bearer` (default), `jwt`, `oauth`, or `none`. In `jwt`, `oauth` and `none` the Pinterest credentials come from the environment variables below
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`
- `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`: Required when `MCP_AUTH_MODE=oauth`
- `PINTEREST_API_BASE_URL`: API base URL (default: `https://api.pinterest.com`; paths carry `/v5`)
- `PINTEREST_API_VERSION`: Parsed but not used to build paths, which are fixed at `/v5`
- `PINTEREST_RATE_LIMIT_PER_MINUTE`: Rate limit ceiling (default: 10)
- `PINTEREST_AD_ACCOUNT_ID`: Ad account ID for stdio mode (and `none`/`jwt`/`oauth` env-credential sessions)
- `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET`, `PINTEREST_REFRESH_TOKEN`: Refresh-token flow; preferred over a static token when all three are set
- `PINTEREST_ACCESS_TOKEN`: Static access token (fallback)
- `PINTEREST_REPORT_POLL_INTERVAL_MS` / `PINTEREST_REPORT_MAX_POLL_ATTEMPTS`: Report polling (defaults 2000 / 30)
- `PINTEREST_VIDEO_UPLOAD_POLL_INTERVAL_MS` / `PINTEREST_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS`: Video processing polling (defaults 20000 / 30)

## Architecture

### Key Components

- **`PinterestHttpClient`** - HTTP client for the Pinterest REST API v5
- **`PinterestService`** - CRUD, bulk ops, duplication, targeting, audience sizing, ad previews
- **`PinterestReportingService`** - Async report submission, polling, and download
- **`PinterestBearerAuthStrategy`** - Access-token or refresh-token auth plus the ad account header
- **`PinterestAccessTokenAdapter`** / **`PinterestRefreshTokenAdapter`** - The two `PinterestAuthAdapter` implementations used for per-session API calls
- **`SessionServiceStore`** - Per-session service instances keyed by session ID

### Key Gotchas

- Cursor pagination: pass the previous response's `bookmark`; an empty or null bookmark means the last page
- Batch create/update answer HTTP 200 even when items fail; per-item `exceptions` are reported as failures
- Campaigns, ad groups and ads cannot be deleted in v5; `pinterest_delete_entity` archives them (irreversible)
- Status values are `ACTIVE`, `PAUSED` and `ARCHIVED`

### Transport

Streamable HTTP via Hono + the MCP SDK's web-standard transport. Health check at `/health`.

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/pinterest-ads?utm_source=github&utm_medium=package-readme&utm_campaign=pinterest-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Pinterest%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=pinterest-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
