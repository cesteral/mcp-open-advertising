# @cesteral/tiktok-mcp

TikTok Ads MCP Server - Campaign management and reporting via TikTok Marketing API v1.3.

Management server for TikTok Ads: CRUD for campaigns, ad groups and ads (legacy and Upgraded Smart+),
synchronous and async reporting, targeting discovery, bulk operations, bid adjustment, audience
estimates and media uploads, with per-session Bearer token authentication.

## Choose Your Path

- **Self-host this connector** when you want direct control of credentials,
  infrastructure, and TikTok Marketing API access.
- **Use Cesteral Intelligence** when the workflow needs approvals before spend
  commits, credential brokering, auditability, and cross-platform execution.

[Self-host quickstart](../../docs/guides/quickstart.md) | [Compare OSS vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=tiktok-mcp) | [Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20TikTok%20Ads%20MCP)

## Features

- **Per-session Bearer token auth** via `TikTokBearerAuthStrategy`: the token comes from `Authorization: Bearer`, the advertiser from the `X-TikTok-Advertiser-Id` header (without it the session opens account-unbound and only `tiktok_list_advertisers` and `tiktok_search_tools` run), and the token is validated against `GET user/info/` when the session is created
- **Streamable HTTP + stdio transports** via Hono + the MCP SDK's web-standard transport
- **OpenTelemetry** instrumentation for traces and metrics
- **Rate limiting** via shared `RateLimiter` class (10/min default, per TikTok access token per process; report calls have their own bucket of the same size)
- **Structured logging** via Pino
- **Automatic `advertiser_id` injection** into GET query params and POST request bodies
- **Dry runs** on every write tool (`dry_run: true`) validate the request without calling TikTok
- **MCP Resources** for entity schemas, examples, hierarchy, reporting and targeting reference
- **MCP Prompts** for campaign setup, reporting, targeting, bulk operations, creative upload and troubleshooting

## MCP Tools

29 tools. Every tool that takes `advertiserId` uses the session-bound advertiser for API calls; the
parameter is informational. Write tools accept an optional `dry_run` (default `false`).

### Core CRUD

#### `tiktok_list_entities`

List entities with page-based pagination.

- `entityType` (required): `campaign`, `adGroup` or `ad`
- `advertiserId` (required)
- `filters` (optional): TikTok filtering object, e.g. `{ primary_status: "STATUS_ALL" }` or `{ campaign_ids: ["123"] }`
- `page` (optional, default 1), `pageSize` (optional, default 10, max 1000)

#### `tiktok_get_entity`

Get a single entity by ID. Parameters: `entityType`, `advertiserId`, `entityId`.

#### `tiktok_get_pacing_status`

Pacing calculator; makes no API call. Parameters: `advertiserId`, `campaignId`, plus spend, budget and
flight dates. Take spend from `tiktok_get_report` and the budget and flight dates from
`tiktok_get_entity`. Flight dates live on ad groups (`schedule_start_time` / `schedule_end_time`), not
campaigns.

#### `tiktok_create_entity`

Create an entity. Parameters: `entityType`, `advertiserId`, `data` (entity fields), `dry_run`.

#### `tiktok_update_entity`

Update an entity. Parameters: `entityType`, `advertiserId`, `entityId`, `data` (fields to update), `dry_run`.

#### `tiktok_delete_entity`

Delete 1-20 entities. TikTok v1.3 has no `/delete/` endpoint for these entities, so this sends
`operation_status: "DELETE"` to the entity's `/status/update/` endpoint. Irreversible.

- `entityType`, `advertiserId` (required)
- `entityIds` (string[], required, max 20)
- `dry_run` (optional)

### Upgraded Smart+

From **2027-01-01** TikTok's legacy `/campaign/create/`, `/adgroup/create/` and `/ad/create/` no longer
create non-Search campaigns, or ad groups and ads under them, for the **Sales** (`WEB_CONVERSIONS`),
**App Promotion** (`APP_PROMOTION`) and **Lead Generation** (`LEAD_GENERATION`) objectives; the replacement
is the Upgraded Smart+ API under `/smart_plus/`. Other objectives (for example `TRAFFIC`) are not offered
by it and stay on the legacy tools. The legacy update endpoints cannot edit Upgraded Smart+ entities, so
these four tools cover read, create, update and status. The ad account must be allowlisted by TikTok for
Upgraded Smart+ campaign management. `entityType` is `campaign`, `adGroup` or `ad`.

#### `tiktok_get_smart_plus_entity`

Read one entity via `/smart_plus/{campaign,adgroup,ad}/get/`. Parameters: `entityType`, `advertiserId`,
`entityId` (a `campaign_id`, `adgroup_id` or `smart_plus_ad_id`).

#### `tiktok_create_smart_plus_entity`

Create a campaign, ad group or ad via `/smart_plus/{campaign,adgroup,ad}/create/`. Same parameters as
`tiktok_create_entity` (`entityType`, `advertiserId`, `data`, `dry_run`) but the payload shapes differ
(ad groups need `promotion_type` and `targeting_spec`; ads take `creative_list`). A `request_id`
(TikTok's idempotency key) is generated for campaigns and ad groups unless `data.request_id` is given.
An ad is returned as `smart_plus_ad_id`.

#### `tiktok_update_smart_plus_entity`

Update via `/smart_plus/{campaign,adgroup,ad}/update/`. Parameters: `entityType`, `advertiserId`, `entityId`,
`data`, `dry_run`. Status changes go through the status tool.

#### `tiktok_update_smart_plus_status`

Enable, pause or delete 1-20 entities via `/smart_plus/{campaign,adgroup,ad}/status/update/`. Parameters:
`entityType`, `advertiserId`, `entityIds`, `operationStatus` (`ENABLE` / `DISABLE` / `DELETE`), `dry_run`.

### Account

#### `tiktok_list_advertisers`

With the TikTok app's credentials on the session (`X-TikTok-App-Id` + `X-TikTok-App-Secret`, or
`TIKTOK_APP_ID` + `TIKTOK_APP_SECRET`), list every advertiser the token is authorized for
(`oauth2/advertiser/get/`); this also works on a session opened without `X-TikTok-Advertiser-Id`.
Otherwise get account info for the session-bound advertiser only (`advertiser/info/` with
`advertiser_ids`). No parameters.

### Reporting

`tiktok_get_report`, `tiktok_get_report_breakdowns` and `tiktok_submit_report` share these parameters:

- `advertiserId`, `dimensions` (string[], e.g. `campaign_id`, `stat_time_day`), `metrics` (string[], e.g. `spend`, `impressions`, `clicks`) (required)
- `reportType` (optional): `BASIC` (default), `AUDIENCE` or `PLAYABLE_MATERIAL`
- `serviceType` (optional, default `AUCTION`) and `dataLevel` (optional, e.g. `AUCTION_CAMPAIGN`, `AUCTION_ADGROUP`, `AUCTION_AD`, `AUCTION_ADVERTISER`)
- Either `datePreset` or both `startDate` and `endDate` (YYYY-MM-DD)

`tiktok_get_report`, `tiktok_get_report_breakdowns` and `tiktok_download_report` return rows through
the shared bounded report view: `mode` (`summary` default: headers, counts and a preview; or `rows` for a
page of rows), `columns`, `offset`, `maxRows` (default 10 for summary, 50 for rows; hard cap 200) and
`aggregateBy` / `aggregateMetrics`, plus `includeComputedMetrics` (CPA, ROAS, CPM, CTR, CPC derived from raw metrics).

#### `tiktok_get_report`

Run a report synchronously via `report/integrated/get/` and return the rows. Also takes `orderField`
and `orderType` (`ASC` / `DESC`).

#### `tiktok_get_report_breakdowns`

The same synchronous report with extra `breakdowns` (string[], required, e.g. `country_code`, `gender`)
added to the dimensions.

#### `tiktok_submit_report`

Create an async report task (`report/task/create/`) and return its task ID without waiting. Also takes
`orderField`, `orderType` and `dry_run`.

#### `tiktok_check_report_status`

Single status check for a submitted task. TikTok's statuses are QUEUING, PROCESSING, SUCCESS, FAILED and
CANCELED. Parameters: `advertiserId`, `taskId`.

#### `tiktok_download_report`

Download and parse the CSV of a finished async task. TikTok issues a signed download URL for the task
(`GET report/task/download/`, valid one hour), which is validated and fetched.

- `advertiserId`, `taskId` (required)
- `storeRawCsv` (optional): keep the full CSV in the session's report store and return a `report-csv://tiktok/{id}` resource URI (expires after 30 minutes)
- Report-view parameters and `includeComputedMetrics` (see above)

### Bulk Operations

#### `tiktok_bulk_update_status`

Enable, disable or delete 1-20 entities of one type. Parameters: `entityType`, `advertiserId`,
`entityIds` (max 20), `operationStatus` (`ENABLE`, `DISABLE` or `DELETE`), `dry_run`.

#### `tiktok_bulk_create_entities`

Create 1-50 entities of one type. Parameters: `entityType`, `advertiserId`, `items` (array of entity
data objects, max 50), `dry_run`.

#### `tiktok_bulk_update_entities`

Update 1-50 entities of one type. Parameters: `entityType`, `advertiserId`, `items` (max 50, each
`{ entityId, data }`), `dry_run`.

### Bid Adjustment

#### `tiktok_adjust_bids`

Set new ad group bid prices with a read-modify-write.

- `advertiserId` (required)
- `adjustments` (required, max 50): each `{ adGroupId, bidPrice }`, the new bid in the advertiser's currency
- `reason` (optional), `dry_run` (optional)

### Targeting

#### `tiktok_search_targeting`

Search location targeting tags via `tool/targeting/search/`.

- `advertiserId` (required)
- `query` (string or string[], required): sent as `keywords`; one keyword for `FUZZY_SEARCH`, up to 1,000 for the batch search types
- `placements` (string[], required, e.g. `["PLACEMENT_TIKTOK"]`), `objectiveType` (required)
- `searchType` (optional): `FUZZY_SEARCH` (default), `BATCH_REGION_SEARCH`, `BATCH_ZIPCODE_SEARCH`
- `promotionType`, `operatingSystem` (`ANDROID` / `IOS`), `geoTypes`, `regionCodes` (optional; `regionCodes` is required for the batch search types)

#### `tiktok_get_targeting_options`

Query one of TikTok's targeting endpoints.

- `advertiserId` (required)
- `optionType` (required): `ACTION_CATEGORY`, `CARRIER`, `DEVICE_MODEL`, `INTEREST_CATEGORY`, `INTEREST_KEYWORD`, `ISP`, `LANGUAGE` or `LOCATION`
- Optional, per option type: `keyword` (`INTEREST_KEYWORD`); `placements`, `objectiveType`, `promotionType`, `operatingSystem` (`LOCATION`); `locationIds`, `scene` (`ISP`); `specialIndustries` (`ACTION_CATEGORY`)

### Specialized

#### `tiktok_duplicate_entity`

Copies a **campaign** with its ad groups and ads, through TikTok's asynchronous copy task
(`/campaign/copy/task/create/`, then `/campaign/copy/task/check/` until the task finishes; the wait is
bounded, about 3 minutes by default). The copy is always created `DISABLE`d, so it cannot deliver until
you enable it. TikTok restricts the copy task to allowlisted apps. Ad groups and ads cannot be
duplicated (TikTok has no copy endpoint for them): the tool refuses them, so read the source with
`tiktok_get_entity` and create a new one with `tiktok_create_entity`. From 2027-01-01 TikTok fails the
copy of non-Search Legacy Manual Flow Sales, App Promotion and Lead Generation campaigns; the Upgraded
Smart+ copy task is not wrapped. Parameters: `entityType`, `advertiserId`, `entityId`, `options`
(`campaign_name`, `budget`, and a shared ad group schedule `schedule_type` / `schedule_start_time` /
`schedule_end_time`), `dry_run`.

#### `tiktok_get_audience_estimate`

Estimated audience size for a targeting configuration (`ad/audience_size/estimate/`). Parameters:
`advertiserId`, `objectiveType`, `targetingConfig` (object), and optional `placements` and `promotionType`.

#### `tiktok_get_ad_preview`

**Not available**: TikTok v1.3 has no ad-preview endpoint, so this tool always returns an error.
Parameters: `advertiserId`, `adId`, `adFormat` (optional).

#### `tiktok_upload_image` / `tiktok_upload_video`

Download an image or video from a URL and upload it to the advertiser's asset library
(`file/image/ad/upload/`, `file/video/ad/upload/`, multipart with the required MD5 signature). Video
uploads are polled until TikTok has processed them. Reference the returned IDs in an ad's
`creatives[]`. Parameters: `advertiserId`, `mediaUrl`, `filename` (image) or `videoName` (video),
`dry_run`.

### Validation

#### `tiktok_validate_entity`

Client-side validation of an entity payload; makes no API call. Parameters: `entityType`, `mode`
(`create` or `update`), `data`, `advertiserId` (optional).

### Discovery

#### `tiktok_search_tools`

Rank this server's tools against a natural-language query.

## Supported Entity Types

| Entity Type | API Object | Notes                                           |
| ----------- | ---------- | ----------------------------------------------- |
| `campaign`  | Campaign   | Top-level entity under advertiser account       |
| `adGroup`   | Ad Group   | Targeting, budget, schedule, bidding, placement |
| `ad`        | Ad         | Carries its creatives (`creatives[]`)           |

**Entity Hierarchy:** Advertiser > Campaign > Ad Group > Ad. There is no standalone creative
entity in v1.3 (no `creative/adcreative/*` endpoints); upload assets with `tiktok_upload_image` /
`tiktok_upload_video` and reference them in the ad's `creatives[]`.

## MCP Resources

| URI                                                                     | Content                                     |
| ----------------------------------------------------------------------- | ------------------------------------------- |
| `entity-hierarchy://tiktok`                                             | Advertiser > Campaign > Ad Group > Ad rules |
| `entity-schema://tiktok/all`, `entity-schema://tiktok/{entityType}`     | Field schemas                               |
| `entity-examples://tiktok/all`, `entity-examples://tiktok/{entityType}` | Example payloads                            |
| `reporting-reference://tiktok`                                          | Dimensions, metrics and report types        |
| `targeting-reference://tiktok`                                          | Targeting fields and lookups                |
| `tool-examples://tiktok/all`                                            | Example calls for every tool                |
| `server-capabilities://tiktok`                                          | Tool groups and capabilities                |
| `report-csv://tiktok/{id}`                                              | Full CSV stored by `tiktok_download_report` |

## MCP Prompts

`tiktok_campaign_setup_workflow`, `tiktok_reporting_workflow`, `tiktok_targeting_discovery_workflow`,
`tiktok_entity_update_workflow`, `tiktok_bulk_operations_workflow`, `tiktok_entity_duplication_workflow`,
`tiktok_creative_upload_workflow`, `tiktok_troubleshoot_entity`, `tiktok_tool_schema_exploration`, and the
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

# Test
pnpm run test
```

## Environment Variables

- `TIKTOK_MCP_PORT`: Server port (default: 3007)
- `TIKTOK_MCP_HOST`: Server host (default: `127.0.0.1` in development, `0.0.0.0` in production)
- `MCP_AUTH_MODE`: Authentication mode - `tiktok-bearer` (default), `jwt`, `oauth`, or `none`
- `MCP_AUTH_SECRET_KEY`: Required when `MCP_AUTH_MODE=jwt`
- `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI`, `MCP_RESOURCE_URI`: Required when `MCP_AUTH_MODE=oauth` (token issuer, signing keys, required audience)
- `TIKTOK_API_BASE_URL`: TikTok Business API base URL (default: `https://business-api.tiktok.com`)
- `TIKTOK_API_VERSION`: API version (default: `v1.3`)
- `TIKTOK_RATE_LIMIT_PER_MINUTE`: Rate limit ceiling per access token (default: 10)
- App-wide limiter (#503). TikTok counts its quota per developer app and per endpoint, shared by every tenant, so the server checks each request against the app's counters as well:
  - `TIKTOK_APP_QUOTA_STORE`: `memory` (default; exact for one instance), `firestore` (shared by every instance and revision) or `off`
  - `TIKTOK_APP_RATE_LIMIT_LEVEL`: the app's TikTok level, `basic` (default), `advanced`, `premium` or `ultimate`
  - `TIKTOK_APP_ENDPOINT_QUOTAS`: JSON overrides, `{"ad/create/": {"qps": 5, "qpm": 150, "qpd": 86400}}`; `*` replaces the app level
  - `TIKTOK_APP_QUOTA_APP_KEY`: names the app's counters (default `TIKTOK_APP_ID`, else `default`)
  - `TIKTOK_APP_QUOTA_TOKEN_SHARE`: the most of an endpoint's per-minute quota one access token may use (default 0.5)
  - `TIKTOK_APP_QUOTA_MAX_WAIT_MS`: the longest a request waits for room before it is refused (default 1000)
  - `TIKTOK_APP_THROTTLE_HOLD_MS`: how long an endpoint is held after TikTok answers 40100 or 40016 (default 300000, TikTok's documented 5 minutes)
  - `TIKTOK_APP_QUOTA_FIRESTORE_COLLECTION` / `TIKTOK_APP_QUOTA_FIRESTORE_DATABASE`: where the `firestore` store keeps its counters (defaults `tiktok_app_quota` / the default database)
  - On the hosted deployment, Terraform's `enable_tiktok_app_quota_store = true` sets these, grants the service Firestore access and adds the TTL policy on `expiresAt`
- `TIKTOK_ACCESS_TOKEN`: Access token for stdio mode
- `TIKTOK_ADVERTISER_ID`: Advertiser ID for stdio mode
- `TIKTOK_REPORT_POLL_INTERVAL_MS` / `TIKTOK_REPORT_MAX_POLL_ATTEMPTS`: Async report polling (defaults: 2000 / 30)
- `TIKTOK_VIDEO_UPLOAD_POLL_INTERVAL_MS` / `TIKTOK_VIDEO_UPLOAD_MAX_POLL_ATTEMPTS`: Video upload status polling (defaults: 20000 / 15)
- `TIKTOK_COPY_TASK_POLL_INTERVAL_MS` / `TIKTOK_COPY_TASK_MAX_POLL_ATTEMPTS`: Campaign copy task polling for `tiktok_duplicate_entity` (defaults: 10000 / 18)

- `TIKTOK_APP_ID` / `TIKTOK_APP_SECRET`: Optional, with `TIKTOK_ACCESS_TOKEN`. With both, `tiktok_list_advertisers`
  lists every advertiser the token is authorized for (`oauth2/advertiser/get/`). In HTTP mode send them as
  `X-TikTok-App-Id` / `X-TikTok-App-Secret`; a session without `X-TikTok-Advertiser-Id` can then list advertisers
  before one is chosen.

`TIKTOK_REFRESH_TOKEN` is read but a refresh-token credential (with the app id and secret) is always rejected:
TikTok documents no refresh endpoint.

## Architecture

### Key Components

- **`TikTokHttpClient`** - HTTP client for TikTok Marketing API v1.3; sends the token in TikTok's `Access-Token` header
- **`TikTokService`** - CRUD, Upgraded Smart+, bulk ops, bids, targeting, audience estimates, uploads
- **`TikTokReportingService`** - Synchronous reports (`report/integrated/get/`) and the async task path (create, check, download)
- **`TikTokBearerAuthStrategy`** - Bearer token + advertiser ID auth
- **`TikTokAccessTokenAdapter`** - Token + advertiser ID for per-session API calls (implements `TikTokAuthAdapter`)
- **`SessionServiceStore`** - Per-session service instances keyed by session ID

### Key Gotchas

- Tools target TikTok Marketing API v1.3 as described by TikTok's official Business API SDK (github.com/tiktok/tiktok-business-api-sdk)
- `advertiser_id` is automatically injected into GET query params and POST request bodies
- Uses page-based pagination (`page`/`page_size`) not cursor-based
- `tiktok_get_report` is synchronous; the async path is `tiktok_submit_report` -> `tiktok_check_report_status` -> `tiktok_download_report`
- Delete and status-update operations accept max 20 entity IDs per call
- `DISABLE` status is used instead of `PAUSED` (TikTok-specific terminology)

### Transport

Streamable HTTP via Hono + the MCP SDK's web-standard transport. Health check at `/health`.

## Contributing

See root [CLAUDE.md](../../CLAUDE.md) for development guidelines, build system details, and monorepo conventions. See the [root README](../../README.md) for full architecture context.

---

## Get Started

**Self-host**: Follow the [deployment guide](../../docs/guides/deployment-instructions.md) to run this server on your own infrastructure.

**Cesteral Intelligence**: [Request access](https://cesteral.com/integrations/tiktok-ads?utm_source=github&utm_medium=package-readme&utm_campaign=tiktok-mcp) -- governed execution with credential brokering, approvals, audit, and multi-tenant access.

**Book a workflow demo**: [See it in action](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20TikTok%20Ads%20MCP) with your own ad accounts.

**Compare options**: [OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=package-readme&utm_campaign=tiktok-mcp)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE.md) for details. This package is part of Cesteral's open-source connector layer; managed hosting and higher-level governance features live outside this repository.
