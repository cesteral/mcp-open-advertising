# @cesteral/snapchat-mcp

Snapchat Ads MCP Server - Campaign management and reporting via Snapchat Ads API v1.

## Purpose

Management server for Snapchat Ads. Provides CRUD operations, async
reporting, targeting discovery, bulk operations, and specialized features like
audience estimation and ad previews. Designed for AI agents to manage
Snapchat Ads campaigns programmatically through the Model Context Protocol with
per-session Bearer token authentication.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and Snapchat Ads API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=snapchat-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Snapchat%20Ads%20MCP)

## Features

- **Per-session auth** via `SnapchatBearerAuthStrategy`: a Bearer access token, or app credentials plus a refresh token with automatic refresh (`X-Snapchat-App-Id` / `X-Snapchat-App-Secret` / `X-Snapchat-Refresh-Token`), with `X-Snapchat-Advertiser-Id` naming the ad account (`X-Snapchat-Org-Id` optional). Without the advertiser header the session opens account-unbound: only `snapchat_list_ad_accounts` and `snapchat_search_tools` run, and every other tool is refused with `account_not_selected` until a new session names an account
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class (`SNAPCHAT_RATE_LIMIT_PER_MINUTE`, default 10/min per Snap user per process; report calls have their own bucket of the same size)
- **Structured logging** via Pino
- **Parent-ID injection on create**: `ad_account_id` (campaign, creative), `campaign_id` (ad squad) and `ad_squad_id` (ad) are filled into the request body from the tool's top-level params
- **Single-account sessions**: every tool asserts its `adAccountId`, and entity-ID operations refuse an entity that belongs to a different ad account
- **MCP Resources** for entity schemas, examples, hierarchy and reporting reference
- **MCP Prompts** for campaign setup, reporting, targeting, bulk operations, updates, creative upload and troubleshooting

## MCP Tools

25 tools: 24 Snapchat tools plus the generated `snapchat_search_tools` discovery tool.
Every tool except `snapchat_list_ad_accounts`, `snapchat_search_targeting`,
`snapchat_get_targeting_options`, `snapchat_get_ad_preview`, `snapchat_download_report`,
`snapchat_validate_entity` and `snapchat_search_tools` takes a required `adAccountId`, which must
equal the session's ad account. Write tools accept an optional `dry_run` (default `false`).

### Core CRUD

| Tool                        | Purpose                                                                         | Key parameters                                                   |
| --------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `snapchat_list_entities`    | List campaigns, ad squads, ads or creatives (cursor pagination via `next_link`) | `entityType`, `campaignId` (adGroup), `adSquadId` (ad), `cursor` |
| `snapchat_get_entity`       | Get one entity by ID                                                            | `entityType`, `entityId`                                         |
| `snapchat_create_entity`    | Create one entity                                                               | `entityType`, `data`, `campaignId` (adGroup), `adSquadId` (ad)   |
| `snapchat_update_entity`    | Read-merge-PUT update of one entity                                             | `entityType`, `entityId`, `data`, `campaignId`/`adSquadId`       |
| `snapchat_delete_entity`    | Delete up to 20 entities (one `DELETE` per ID, irreversible)                    | `entityType`, `entityIds`                                        |
| `snapchat_duplicate_entity` | Copy a campaign (read + create)                                                 | `entityType` (`campaign`), `entityId`, `options`                 |

### Account

| Tool                        | Purpose                                                                             | Key parameters    |
| --------------------------- | ----------------------------------------------------------------------------------- | ----------------- |
| `snapchat_list_ad_accounts` | List the organization's ad accounts (needs `X-Snapchat-Org-Id` / `SNAPCHAT_ORG_ID`) | `cursor`, `limit` |

### Reporting

> `snapchat_get_report`, `snapchat_get_report_breakdowns` and `snapchat_download_report` return data using the shared bounded report-view contract: `mode` (`"summary"` default — headers + counts + 10-row preview, or `"rows"` for a paginated rows page), `columns` (project to selected columns), `offset` (zero-based pagination), and `maxRows` (page size; default 10 for summary, 50 for rows; hard cap 200).
>
> `spend` is micro-currency (1,000,000 = 1.00 of the account currency). With `includeComputedMetrics`, `snapchat_get_report`, `snapchat_get_report_breakdowns` and `snapchat_download_report` convert it (and `conversion_purchases_value`) before computing CPA/CPM/CPC/CTR/ROAS.

| Tool                             | Purpose                                                             | Key parameters                                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `snapchat_get_report`            | Submit, poll and download an async stats report                     | `fields`, `datePreset` or `startTime`+`endTime`, `granularity` (`TOTAL`/`DAY`/`HOUR`/`LIFETIME`), `dimensionType` (`CAMPAIGN`/`AD_SQUAD`/`AD`), `includeComputedMetrics` |
| `snapchat_get_report_breakdowns` | Same, split by a geo/demographic/device/interest `report_dimension` | as above + `reportDimension` (`country`, `region`, `dma`, `gender`, `age`, `age,gender`, `os`, `make`, `lifestyle_category`, `country,os`, `os,country`)                 |
| `snapchat_submit_report`         | Submit without waiting                                              | `fields`, dates, `granularity`, `dimensionType`                                                                                                                          |
| `snapchat_check_report_status`   | One status check                                                    | `taskId`                                                                                                                                                                 |
| `snapchat_download_report`       | Download and parse a finished report CSV                            | `downloadUrl`, `storeRawCsv`, `includeComputedMetrics`                                                                                                                   |

**Time ranges.** Snapchat measures days in the ad account's timezone and requires `DAY`-granularity `start_time`/`end_time` on that day boundary, on the start of an hour. `datePreset` reads the account's timezone (once per session) and resolves to local midnight, with `end_time` at the midnight after the last day. Explicit `startTime`/`endTime` are sent as given, and a `DAY`/`HOUR` timestamp with minutes or seconds off the hour is refused before any request. `reportDimension` is sent as Snapchat's `report_dimension` parameter; `HOUR` granularity cannot be combined with it, and region, dma, make and lifestyle_category return delivery metrics only. Both rules are from Snapchat's Measurement docs.

### Bulk Operations and Bids

| Tool                            | Purpose                                                                     | Key parameters                                                         |
| ------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `snapchat_bulk_update_status`   | Set `ACTIVE` or `PAUSED` on up to 20 entities                               | `entityType`, `entityIds`, `operationStatus`, `campaignId`/`adSquadId` |
| `snapchat_bulk_create_entities` | Create up to 50 entities in one POST                                        | `entityType`, `items`, `campaignId`/`adSquadId`                        |
| `snapchat_bulk_update_entities` | Read-merge update of up to 50 entities, one PUT per parent route            | `entityType`, `items[{entityId, data}]`, `campaignId`/`adSquadId`      |
| `snapchat_adjust_bids`          | Read-modify-write of ad squad `bid_micro` (price given in account currency) | `adjustments[{adGroupId, bidPrice}]`                                   |

### Targeting, Audience and Preview

| Tool                             | Purpose                                                    | Key parameters                                    |
| -------------------------------- | ---------------------------------------------------------- | ------------------------------------------------- |
| `snapchat_search_targeting`      | Keyword search over a targeting list (scans up to 5 pages) | `targetingType`, `countryCode`, `query`, `limit`  |
| `snapchat_get_targeting_options` | Browse a targeting endpoint page by page                   | `targetingType`, `countryCode`, `limit`, `cursor` |
| `snapchat_get_audience_estimate` | Audience size via `audience_size_v2`                       | `targetingConfig`                                 |
| `snapchat_get_ad_preview`        | Creative preview link                                      | `creativeId`                                      |

### Media

| Tool                    | Purpose                                                | Key parameters     |
| ----------------------- | ------------------------------------------------------ | ------------------ |
| `snapchat_upload_image` | Upload an image from a public URL to the media library | `mediaUrl`, `name` |
| `snapchat_upload_video` | Upload a video from a public URL to the media library  | `mediaUrl`, `name` |

### Client-side and Discovery

| Tool                         | Purpose                                                                  | Key parameters                                                                 |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `snapchat_validate_entity`   | Validate an entity payload without calling the API                       | `entityType`, `mode` (`create`/`update`), `data`                               |
| `snapchat_get_pacing_status` | Pacing from caller-supplied spend, budget and flight dates (no API call) | `campaignId`, `spendToDate`, `budgetTotal`, `flightStartDate`, `flightEndDate` |
| `snapchat_search_tools`      | Rank this server's tools for a natural-language query                    | `query`, `limit`                                                               |

## Supported Entity Types

| Entity Type | API Object | Notes                                           |
| ----------- | ---------- | ----------------------------------------------- |
| `campaign`  | Campaign   | Top-level entity under the ad account           |
| `adGroup`   | Ad Squad   | Targeting, budget, schedule, bidding, placement |
| `ad`        | Ad         | Links a creative to an ad squad                 |
| `creative`  | Creative   | Video/image creative assets                     |

**Entity Hierarchy:** Ad Account > Campaign > Ad Squad > Ad (+ Creatives)

## MCP Resources

| URI                                                                         | Content                                       |
| --------------------------------------------------------------------------- | --------------------------------------------- |
| `entity-hierarchy://snapchat`                                               | Ad Account > Campaign > Ad Squad > Ad rules   |
| `entity-schema://snapchat/all`, `entity-schema://snapchat/{entityType}`     | Field schemas                                 |
| `entity-examples://snapchat/all`, `entity-examples://snapchat/{entityType}` | Example payloads                              |
| `reporting-reference://snapchat`                                            | Async stats flow, metric fields and examples  |
| `tool-examples://snapchat/all`                                              | Example calls for every tool                  |
| `server-capabilities://snapchat`                                            | Tool groups and capabilities                  |
| `report-csv://snapchat/{id}`                                                | Full CSV stored by `snapchat_download_report` |

## MCP Prompts

`snapchat_campaign_setup_workflow`, `snapchat_reporting_workflow`, `snapchat_targeting_discovery_workflow`,
`snapchat_entity_update_workflow`, `snapchat_bulk_operations_workflow`, `snapchat_creative_upload_workflow`,
`snapchat_troubleshoot_entity`, `snapchat_tool_schema_exploration`, and the fleet-wide
`cross_platform_campaign_setup` and `cross_platform_performance_comparison`.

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
```

## Environment Variables

- `SNAPCHAT_MCP_PORT`: Server port (default: 3009)
- `SNAPCHAT_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `snapchat-bearer` (default), `jwt`, `oauth`, or `none`. In `jwt`, `oauth` and `none` the Snapchat credentials come from the environment variables below
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`
- `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`: Required when `MCP_AUTH_MODE=oauth`
- `SNAPCHAT_API_BASE_URL`: Snapchat Ads API base URL (default: `https://adsapi.snapchat.com`; all paths are `/v1/...`)
- `SNAPCHAT_RATE_LIMIT_PER_MINUTE`: Per-process, per-Snap-user rate limit ceiling (default: 10)
- `SNAPCHAT_AD_ACCOUNT_ID`: Ad account ID for stdio mode (and `none`/`jwt`/`oauth` env-credential sessions)
- `SNAPCHAT_ORG_ID`: Organization ID, required by `snapchat_list_ad_accounts`
- `SNAPCHAT_APP_ID`, `SNAPCHAT_APP_SECRET`, `SNAPCHAT_REFRESH_TOKEN`: Refresh-token flow; preferred over a static token when all three are set
- `SNAPCHAT_ACCESS_TOKEN`: Static access token (fallback; stops working when it expires)
- `SNAPCHAT_REPORT_POLL_INTERVAL_MS` / `SNAPCHAT_REPORT_MAX_POLL_ATTEMPTS`: Report polling (defaults 2000 / 30)
- `SNAPCHAT_IMAGE_UPLOAD_POLL_INTERVAL_MS` / `SNAPCHAT_IMAGE_UPLOAD_MAX_POLL_ATTEMPTS`: Image processing polling (defaults 2000 / 30)
- `SNAPCHAT_VIDEO_UPLOAD_POLL_INTERVAL_MS` / `SNAPCHAT_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS`: Video processing polling (defaults 20000 / 30)

## Architecture

### Key Components

- **`SnapchatHttpClient`** - HTTP client for Snapchat Ads API v1
- **`SnapchatService`** - CRUD, bulk ops, targeting, audience estimates, ad previews
- **`SnapchatReportingService`** - Async report submission, polling, and download
- **`SnapchatBearerAuthStrategy`** - Bearer token (or refresh-token headers) + ad account ID auth
- **`SnapchatAccessTokenAdapter`** / **`SnapchatRefreshTokenAdapter`** - The two `SnapchatAuthAdapter` implementations used for per-session API calls
- **`SessionServiceStore`** - Per-session service instances keyed by session ID

### Key Gotchas

- The ad account is in URL paths (`/v1/adaccounts/{id}/...`); entity-ID routes (`/v1/campaigns/{id}`, `/v1/adsquads/{id}`, …) carry none, so the service checks each fetched entity's account (walking ad → ad squad → campaign when needed) against the session's
- Create injects the parent ID into the body (`ad_account_id` / `campaign_id` / `ad_squad_id`); a conflicting value in `data` is refused
- Cursor-based pagination: `paging.next_link` is returned as the cursor and followed verbatim
- Reporting is async: submit report -> poll for completion -> download results
- Status values are `ACTIVE` and `PAUSED`; deletion is a separate, irreversible tool (max 20 IDs per call)
- Money fields are micro-currency (`daily_budget_micro`, `bid_micro`, report `spend`)

### Transport

Streamable HTTP via Hono + the MCP SDK's web-standard transport. Health check at `/health`.

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/snapchat-ads?utm_source=github&utm_medium=package-readme&utm_campaign=snapchat-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Snapchat%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=snapchat-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
